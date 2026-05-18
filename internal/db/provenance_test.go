package db

import (
	"encoding/json"
	"testing"

	"zombiezen.com/go/sqlite"
)

// TestProvenanceStampedOnAllWrites locks in the contract that every write
// path stamps updated_by (and deleted_by on soft-deletes) with the current
// actor. The LWW merge in sync uses (updated_at, updated_by) as the tiebreak;
// if any write path leaves updated_by as the schema default '', a same-ms
// collision becomes order-dependent on whichever row the merge SQL happens
// to pick. Regression for things ticket 01krrsgeztpegcrvak67p364gs.
func TestProvenanceStampedOnAllWrites(t *testing.T) {
	t.Setenv("THINGS_ACTOR", "test-actor")
	_, conn := connForTest(t)

	parent, err := CreateThing(conn, CreateParams{Title: "parent"})
	if err != nil {
		t.Fatalf("CreateThing parent: %v", err)
	}
	child, err := CreateThing(conn, CreateParams{Title: "child"})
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

	if _, err := DeleteEdge(conn, edge.SourceID, edge.TargetID, edge.Type); err != nil {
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
