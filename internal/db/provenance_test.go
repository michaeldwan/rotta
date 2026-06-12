package db

import (
	"encoding/json"
	"testing"

	"zombiezen.com/go/sqlite"
)

// TestProvenanceStampedOnAllWrites locks in the contract that every write
// path stamps updated_by (and deleted_by on soft-deletes) with the current
// actor. The LWW merge in sync uses (updated_at, updated_by) as the tiebreak;
// if any write path leaves updated_by as the empty-string schema default, a same-ms
// collision becomes order-dependent on whichever row the merge SQL happens
// to pick. Regression for things ticket 01krrsgeztpegcrvak67p364gs.
func TestProvenanceStampedOnAllWrites(t *testing.T) {
	t.Setenv("THINGS_ACTOR", "test-actor")
	_, conn := connForTest(t)

	parent, err := CreateThing(conn, CreateParams{Type: ThingTypeWork, Title: "parent"})
	if err != nil {
		t.Fatalf("CreateThing parent: %v", err)
	}
	child, err := CreateThing(conn, CreateParams{Type: ThingTypeWork, Title: "child", Body: "child body"})
	if err != nil {
		t.Fatalf("CreateThing child: %v", err)
	}

	if got := updatedBy(t, conn, "things", "id", parent.ID); got != "test-actor" {
		t.Errorf("CreateThing updated_by = %q, want test-actor", got)
	}

	newTitle := "renamed"
	if _, err := UpdateThing(conn, parent.ID, UpdateParams{Title: &newTitle}); err != nil {
		t.Fatalf("UpdateThing: %v", err)
	}
	if got := updatedBy(t, conn, "things", "id", parent.ID); got != "test-actor" {
		t.Errorf("UpdateThing updated_by = %q, want test-actor", got)
	}

	if err := SetProperty(conn, parent.ID, "type", json.RawMessage(`"task"`)); err != nil {
		t.Fatalf("SetProperty: %v", err)
	}
	if got := propertyUpdatedBy(t, conn, parent.ID, "type"); got != "test-actor" {
		t.Errorf("SetProperty updated_by = %q, want test-actor", got)
	}

	if err := DeleteProperty(conn, parent.ID, "type"); err != nil {
		t.Fatalf("DeleteProperty: %v", err)
	}
	upd, del := propertyDeletionStamps(t, conn, parent.ID, "type")
	if upd != "test-actor" || del != "test-actor" {
		t.Errorf("DeleteProperty (updated_by, deleted_by) = (%q, %q), want both test-actor", upd, del)
	}

	edge, err := CreateEdge(conn, child.ID, parent.ID, CreateEdgeParams{Type: "child_of"})
	if err != nil {
		t.Fatalf("CreateEdge: %v", err)
	}
	if got := edgeUpdatedBy(t, conn, edge.SourceID, edge.TargetID, edge.Type); got != "test-actor" {
		t.Errorf("CreateEdge updated_by = %q, want test-actor", got)
	}

	if _, err := DeleteEdge(conn, edge.SourceID, edge.TargetID, edge.Type, ""); err != nil {
		t.Fatalf("DeleteEdge: %v", err)
	}
	upd, del = edgeDeletionStamps(t, conn, edge.SourceID, edge.TargetID, edge.Type)
	if upd != "test-actor" || del != "test-actor" {
		t.Errorf("DeleteEdge (updated_by, deleted_by) = (%q, %q), want both test-actor", upd, del)
	}

	// Resurrect path: a CreateEdge that hits the ON CONFLICT branch must
	// re-stamp updated_by with the resurrecting actor and clear deleted_by.
	t.Setenv("THINGS_ACTOR", "second-actor")
	if _, err := CreateEdge(conn, child.ID, parent.ID, CreateEdgeParams{Type: "child_of"}); err != nil {
		t.Fatalf("CreateEdge resurrect: %v", err)
	}
	upd, del = edgeDeletionStamps(t, conn, edge.SourceID, edge.TargetID, edge.Type)
	if upd != "second-actor" || del != "" {
		t.Errorf("resurrect (updated_by, deleted_by) = (%q, %q), want (second-actor, \"\")", upd, del)
	}
}

// TestProvenanceRoundTrip verifies that updated_by survives the DB→struct
// read path across every query that uses scanThing, scanEdge, or populates
// EdgeRef. The companion test (TestProvenanceStampedOnAllWrites) proves the
// value reaches the DB via raw SQL; this proves the struct reads it back.
// Without this, a column-index mismatch in scanThing silently produces "" —
// which omitempty hides from JSON output.
func TestProvenanceRoundTrip(t *testing.T) {
	t.Setenv("THINGS_ACTOR", "alice")
	_, conn := connForTest(t)

	// --- Thing: Create and read back ---
	created, err := CreateThing(conn, CreateParams{Type: ThingTypeWork, Title: "round-trip"})
	if err != nil {
		t.Fatalf("CreateThing: %v", err)
	}
	if created.UpdatedBy != "alice" {
		t.Errorf("CreateThing.UpdatedBy = %q, want alice", created.UpdatedBy)
	}

	got, err := GetThing(conn, created.ID)
	if err != nil {
		t.Fatalf("GetThing: %v", err)
	}
	if got.UpdatedBy != "alice" {
		t.Errorf("GetThing.UpdatedBy = %q, want alice", got.UpdatedBy)
	}

	gotByPrefix, err := GetThingByPrefix(conn, created.ID[:8])
	if err != nil {
		t.Fatalf("GetThingByPrefix: %v", err)
	}
	if gotByPrefix.UpdatedBy != "alice" {
		t.Errorf("GetThingByPrefix.UpdatedBy = %q, want alice", gotByPrefix.UpdatedBy)
	}

	// --- Thing: Update changes updated_by ---
	t.Setenv("THINGS_ACTOR", "bob")
	newTitle := "renamed"
	updated, err := UpdateThing(conn, created.ID, UpdateParams{Title: &newTitle})
	if err != nil {
		t.Fatalf("UpdateThing: %v", err)
	}
	if updated.UpdatedBy != "bob" {
		t.Errorf("UpdateThing.UpdatedBy = %q, want bob", updated.UpdatedBy)
	}

	// --- ListThings ---
	t.Setenv("THINGS_ACTOR", "alice")
	listed, err := ListThings(conn, ListParams{})
	if err != nil {
		t.Fatalf("ListThings: %v", err)
	}
	if len(listed) == 0 {
		t.Fatal("ListThings returned 0 things")
	}
	if listed[0].UpdatedBy != "bob" {
		t.Errorf("ListThings[0].UpdatedBy = %q, want bob", listed[0].UpdatedBy)
	}

	// --- Edge: Create and read via struct ---
	child, err := CreateThing(conn, CreateParams{Type: ThingTypeWork, Title: "child", Body: "child body"})
	if err != nil {
		t.Fatalf("CreateThing child: %v", err)
	}
	edge, err := CreateEdge(conn, child.ID, created.ID, CreateEdgeParams{Type: "child_of"})
	if err != nil {
		t.Fatalf("CreateEdge: %v", err)
	}
	if edge.UpdatedBy != "alice" {
		t.Errorf("CreateEdge.UpdatedBy = %q, want alice", edge.UpdatedBy)
	}
	if edge.UpdatedAt == "" {
		t.Error("CreateEdge.UpdatedAt is empty")
	}

	// --- EdgeRef: read via GetEdges (attachEdgesBulk path) ---
	edges, err := GetEdges(conn, created.ID)
	if err != nil {
		t.Fatalf("GetEdges: %v", err)
	}
	if edges == nil || len(edges.Incoming["child_of"]) == 0 {
		t.Fatal("expected incoming child_of edge ref")
	}
	ref := edges.Incoming["child_of"][0]
	if ref.UpdatedBy != "alice" {
		t.Errorf("EdgeRef.UpdatedBy = %q, want alice", ref.UpdatedBy)
	}
	if ref.UpdatedAt == "" {
		t.Error("EdgeRef.UpdatedAt is empty")
	}

	// --- GetChildren (scanThing path) ---
	children, err := GetChildren(conn, created.ID)
	if err != nil {
		t.Fatalf("GetChildren: %v", err)
	}
	if len(children) != 1 || children[0].UpdatedBy != "alice" {
		t.Errorf("GetChildren[0].UpdatedBy = %q, want alice", children[0].UpdatedBy)
	}

	// --- ListReady (scanThing + extra column path) ---
	// Use a standalone ready thing — child is collapsed beneath its parent
	// under the roots-only rule, so it would not appear here.
	orphan, err := CreateThing(conn, CreateParams{Type: ThingTypeWork, Title: "orphan", Body: "orphan body", Status: "planned", Outcome: "o"})
	if err != nil {
		t.Fatalf("CreateThing orphan: %v", err)
	}
	ready, err := ListReady(conn, "", nil)
	if err != nil {
		t.Fatalf("ListReady: %v", err)
	}
	found := false
	for _, r := range ready {
		if r.ID == orphan.ID {
			found = true
			if r.UpdatedBy != "alice" {
				t.Errorf("ListReady orphan.UpdatedBy = %q, want alice", r.UpdatedBy)
			}
		}
	}
	if !found {
		t.Error("orphan not found in ListReady output")
	}

	// --- ListRootThings (scanThing path) ---
	roots, err := ListRootThings(conn)
	if err != nil {
		t.Fatalf("ListRootThings: %v", err)
	}
	for _, r := range roots {
		if r.ID == created.ID && r.UpdatedBy != "bob" {
			t.Errorf("ListRootThings root.UpdatedBy = %q, want bob", r.UpdatedBy)
		}
	}

	// --- WalkPlanAncestors (scanThing path) ---
	plan, err := CreateThing(conn, CreateParams{
		Type:  ThingTypeWork,
		Title: "plan",
	})
	if err != nil {
		t.Fatalf("CreateThing plan: %v", err)
	}
	planChild, err := CreateThing(conn, CreateParams{Type: ThingTypeWork, Title: "plan-child"})
	if err != nil {
		t.Fatalf("CreateThing plan-child: %v", err)
	}
	if _, err := CreateEdge(conn, planChild.ID, plan.ID, CreateEdgeParams{Type: "child_of"}); err != nil {
		t.Fatalf("link plan-child: %v", err)
	}
	ancestors, err := WalkPlanAncestors(conn, planChild.ID)
	if err != nil {
		t.Fatalf("WalkPlanAncestors: %v", err)
	}
	if len(ancestors) != 1 || ancestors[0].UpdatedBy != "alice" {
		t.Errorf("WalkPlanAncestors[0].UpdatedBy = %q, want alice", ancestors[0].UpdatedBy)
	}

	// --- GetSiblings (scanThing path) ---
	sibling, err := CreateThing(conn, CreateParams{Type: ThingTypeWork, Title: "sibling"})
	if err != nil {
		t.Fatalf("CreateThing sibling: %v", err)
	}
	if _, err := CreateEdge(conn, sibling.ID, plan.ID, CreateEdgeParams{Type: "child_of"}); err != nil {
		t.Fatalf("link sibling: %v", err)
	}
	siblings, err := GetSiblings(conn, planChild.ID)
	if err != nil {
		t.Fatalf("GetSiblings: %v", err)
	}
	if len(siblings) != 1 || siblings[0].UpdatedBy != "alice" {
		t.Errorf("GetSiblings[0].UpdatedBy = %q, want alice", siblings[0].UpdatedBy)
	}
}

func updatedBy(t *testing.T, conn *sqlite.Conn, table, idCol, id string) string {
	t.Helper()
	var v string
	if err := QueryRow(conn, "SELECT updated_by FROM "+table+" WHERE "+idCol+" = ?",
		func(stmt *sqlite.Stmt) error { v = stmt.ColumnText(0); return nil }, id,
	); err != nil {
		t.Fatalf("read updated_by: %v", err)
	}
	return v
}

func propertyUpdatedBy(t *testing.T, conn *sqlite.Conn, thingID, key string) string {
	t.Helper()
	var v string
	if err := QueryRow(conn,
		"SELECT updated_by FROM properties WHERE thing_id = ? AND key = ?",
		func(stmt *sqlite.Stmt) error { v = stmt.ColumnText(0); return nil },
		thingID, key,
	); err != nil {
		t.Fatalf("read property updated_by: %v", err)
	}
	return v
}

func propertyDeletionStamps(t *testing.T, conn *sqlite.Conn, thingID, key string) (string, string) {
	t.Helper()
	var upd, del string
	if err := QueryRow(conn,
		"SELECT updated_by, COALESCE(deleted_by, '') FROM properties WHERE thing_id = ? AND key = ?",
		func(stmt *sqlite.Stmt) error {
			upd = stmt.ColumnText(0)
			del = stmt.ColumnText(1)
			return nil
		},
		thingID, key,
	); err != nil {
		t.Fatalf("read property stamps: %v", err)
	}
	return upd, del
}

func edgeUpdatedBy(t *testing.T, conn *sqlite.Conn, src, tgt, etype string) string {
	t.Helper()
	var v string
	if err := QueryRow(conn,
		"SELECT updated_by FROM edges WHERE source_id = ? AND target_id = ? AND type = ?",
		func(stmt *sqlite.Stmt) error { v = stmt.ColumnText(0); return nil },
		src, tgt, etype,
	); err != nil {
		t.Fatalf("read edge updated_by: %v", err)
	}
	return v
}

func edgeDeletionStamps(t *testing.T, conn *sqlite.Conn, src, tgt, etype string) (string, string) {
	t.Helper()
	var upd, del string
	if err := QueryRow(conn,
		"SELECT updated_by, COALESCE(deleted_by, '') FROM edges WHERE source_id = ? AND target_id = ? AND type = ?",
		func(stmt *sqlite.Stmt) error {
			upd = stmt.ColumnText(0)
			del = stmt.ColumnText(1)
			return nil
		},
		src, tgt, etype,
	); err != nil {
		t.Fatalf("read edge stamps: %v", err)
	}
	return upd, del
}
