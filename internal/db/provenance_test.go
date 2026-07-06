package db

import (
	"encoding/json"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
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
	require.NoError(t, err, "CreateThing parent")
	child, err := CreateThing(conn, CreateParams{Type: ThingTypeWork, Title: "child", Body: NewProseLiteral("child body")})
	require.NoError(t, err, "CreateThing child")

	assert.Equal(t, "test-actor", updatedBy(t, conn, "things", "id", parent.ID), "CreateThing updated_by")

	newTitle := "renamed"
	_, _, err = UpdateThing(conn, parent.ID, UpdateParams{Title: &newTitle})
	require.NoError(t, err, "UpdateThing")
	assert.Equal(t, "test-actor", updatedBy(t, conn, "things", "id", parent.ID), "UpdateThing updated_by")

	require.NoError(t, SetProperty(conn, parent.ID, "type", json.RawMessage(`"task"`)), "SetProperty")
	assert.Equal(t, "test-actor", propertyUpdatedBy(t, conn, parent.ID, "type"), "SetProperty updated_by")

	require.NoError(t, DeleteProperty(conn, parent.ID, "type"), "DeleteProperty")
	upd, del := propertyDeletionStamps(t, conn, parent.ID, "type")
	assert.Equal(t, "test-actor", upd, "DeleteProperty updated_by")
	assert.Equal(t, "test-actor", del, "DeleteProperty deleted_by")

	edge, _, err := CreateEdge(conn, child.ID, parent.ID, CreateEdgeParams{Type: "child_of"})
	require.NoError(t, err, "CreateEdge")
	assert.Equal(t, "test-actor", edgeUpdatedBy(t, conn, edge.SourceID, edge.TargetID, edge.Type), "CreateEdge updated_by")

	_, err = DeleteEdge(conn, edge.SourceID, edge.TargetID, DeleteEdgeParams{Type: edge.Type})
	require.NoError(t, err, "DeleteEdge")
	upd, del = edgeDeletionStamps(t, conn, edge.SourceID, edge.TargetID, edge.Type)
	assert.Equal(t, "test-actor", upd, "DeleteEdge updated_by")
	assert.Equal(t, "test-actor", del, "DeleteEdge deleted_by")

	// Resurrect path: a CreateEdge that hits the ON CONFLICT branch must
	// re-stamp updated_by with the resurrecting actor and clear deleted_by.
	t.Setenv("THINGS_ACTOR", "second-actor")
	_, _, err = CreateEdge(conn, child.ID, parent.ID, CreateEdgeParams{Type: "child_of"})
	require.NoError(t, err, "CreateEdge resurrect")
	upd, del = edgeDeletionStamps(t, conn, edge.SourceID, edge.TargetID, edge.Type)
	assert.Equal(t, "second-actor", upd, "resurrect updated_by")
	assert.Equal(t, "", del, "resurrect deleted_by")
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
	require.NoError(t, err, "CreateThing")
	assert.Equal(t, "alice", created.UpdatedBy, "CreateThing.UpdatedBy")

	got, err := GetThing(conn, created.ID)
	require.NoError(t, err, "GetThing")
	assert.Equal(t, "alice", got.UpdatedBy, "GetThing.UpdatedBy")

	gotByPrefix, err := GetThingByPrefix(conn, created.ID[:8])
	require.NoError(t, err, "GetThingByPrefix")
	assert.Equal(t, "alice", gotByPrefix.UpdatedBy, "GetThingByPrefix.UpdatedBy")

	// --- Thing: Update changes updated_by ---
	t.Setenv("THINGS_ACTOR", "bob")
	newTitle := "renamed"
	updated, _, err := UpdateThing(conn, created.ID, UpdateParams{Title: &newTitle})
	require.NoError(t, err, "UpdateThing")
	assert.Equal(t, "bob", updated.UpdatedBy, "UpdateThing.UpdatedBy")

	// --- ListThings ---
	t.Setenv("THINGS_ACTOR", "alice")
	listed, err := ListThings(conn, ListParams{})
	require.NoError(t, err, "ListThings")
	require.NotEmpty(t, listed, "ListThings returned 0 things")
	assert.Equal(t, "bob", listed[0].UpdatedBy, "ListThings[0].UpdatedBy")

	// --- Edge: Create and read via struct ---
	child, err := CreateThing(conn, CreateParams{Type: ThingTypeWork, Title: "child", Body: NewProseLiteral("child body")})
	require.NoError(t, err, "CreateThing child")
	edge, _, err := CreateEdge(conn, child.ID, created.ID, CreateEdgeParams{Type: "child_of"})
	require.NoError(t, err, "CreateEdge")
	assert.Equal(t, "alice", edge.UpdatedBy, "CreateEdge.UpdatedBy")
	assert.NotEmpty(t, edge.UpdatedAt, "CreateEdge.UpdatedAt is empty")

	// --- EdgeRef: read via GetEdges (attachEdgesBulk path) ---
	edges, err := GetEdges(conn, created.ID)
	require.NoError(t, err, "GetEdges")
	require.NotNil(t, edges, "expected incoming child_of edge ref")
	require.NotEmpty(t, edges.Incoming["child_of"], "expected incoming child_of edge ref")
	ref := edges.Incoming["child_of"][0]
	assert.Equal(t, "alice", ref.UpdatedBy, "EdgeRef.UpdatedBy")
	assert.NotEmpty(t, ref.UpdatedAt, "EdgeRef.UpdatedAt is empty")

	// --- GetChildren (scanThing path) ---
	children, err := GetChildren(conn, created.ID)
	require.NoError(t, err, "GetChildren")
	require.Len(t, children, 1)
	assert.Equal(t, "alice", children[0].UpdatedBy, "GetChildren[0].UpdatedBy")

	// --- ListReady (scanThing + extra column path) ---
	// Use a standalone ready thing — child is collapsed beneath its parent
	// under the roots-only rule, so it would not appear here.
	orphan, err := CreateThing(conn, CreateParams{Type: ThingTypeWork, Title: "orphan", Body: NewProseLiteral("orphan body"), Status: "planned", Outcome: NewProseLiteral("o"), Conditions: NewProseLiteral("c")})
	require.NoError(t, err, "CreateThing orphan")
	ready, err := ListReady(conn, ListReadyParams{})
	require.NoError(t, err, "ListReady")
	found := false
	for _, r := range ready {
		if r.ID == orphan.ID {
			found = true
			assert.Equal(t, "alice", r.UpdatedBy, "ListReady orphan.UpdatedBy")
		}
	}
	assert.True(t, found, "orphan not found in ListReady output")

	// --- ListRootThings (scanThing path) ---
	roots, err := ListRootThings(conn, nil)
	require.NoError(t, err, "ListRootThings")
	for _, r := range roots {
		if r.ID == created.ID {
			assert.Equal(t, "bob", r.UpdatedBy, "ListRootThings root.UpdatedBy")
		}
	}

	// --- WalkPlanAncestors (scanThing path) ---
	plan, err := CreateThing(conn, CreateParams{
		Type:  ThingTypeWork,
		Title: "plan",
	})
	require.NoError(t, err, "CreateThing plan")
	planChild, err := CreateThing(conn, CreateParams{Type: ThingTypeWork, Title: "plan-child"})
	require.NoError(t, err, "CreateThing plan-child")
	_, _, err = CreateEdge(conn, planChild.ID, plan.ID, CreateEdgeParams{Type: "child_of"})
	require.NoError(t, err, "link plan-child")
	ancestors, err := WalkPlanAncestors(conn, planChild.ID)
	require.NoError(t, err, "WalkPlanAncestors")
	require.Len(t, ancestors, 1)
	assert.Equal(t, "alice", ancestors[0].UpdatedBy, "WalkPlanAncestors[0].UpdatedBy")

	// --- GetSiblings (scanThing path) ---
	sibling, err := CreateThing(conn, CreateParams{Type: ThingTypeWork, Title: "sibling"})
	require.NoError(t, err, "CreateThing sibling")
	_, _, err = CreateEdge(conn, sibling.ID, plan.ID, CreateEdgeParams{Type: "child_of"})
	require.NoError(t, err, "link sibling")
	siblings, err := GetSiblings(conn, planChild.ID)
	require.NoError(t, err, "GetSiblings")
	require.Len(t, siblings, 1)
	assert.Equal(t, "alice", siblings[0].UpdatedBy, "GetSiblings[0].UpdatedBy")
}

// TestIdentityColumnsStampedOnCreateAndUpdate proves the six per-write identity
// twins land on a create and that an update re-stamps the updated_* trio (and
// leaves the created_* trio fixed). The composite render fields follow from the
// columns. Regression for the actor/host/session promotion to first-class columns.
func TestIdentityColumnsStampedOnCreateAndUpdate(t *testing.T) {
	// Clear the harness's own session signal so the test controls session purely
	// via THINGS_SESSION (Session falls back to CLAUDE_CODE_SESSION_ID otherwise).
	t.Setenv("CLAUDE_CODE_SESSION_ID", "")
	t.Setenv("THINGS_ACTOR", "claude-code/2.1")
	t.Setenv("THINGS_HOST", "lab")
	t.Setenv("THINGS_SESSION", "abcd1234ef")
	_, conn := connForTest(t)

	created, err := CreateThing(conn, CreateParams{Type: ThingTypeWork, Title: "stamp me"})
	require.NoError(t, err, "CreateThing")
	assert.Equal(t, "claude-code/2.1", created.CreatedBy, "created_by")
	assert.Equal(t, "lab", created.CreatedHost, "created_host")
	assert.Equal(t, "lab", created.UpdatedHost, "updated_host")
	assert.Equal(t, "abcd1234", created.CreatedSession, "created_session (truncated to 8)")
	assert.Equal(t, "abcd1234", created.UpdatedSession, "updated_session")
	assert.Equal(t, "claude-code/2.1@lab · abcd1234", created.CreatedIdentity, "created_identity")
	assert.Equal(t, "claude-code/2.1@lab · abcd1234", created.UpdatedIdentity, "updated_identity")

	// A second actor/host/session updates the row: updated_* re-stamps, created_*
	// stays fixed at the original write.
	t.Setenv("THINGS_ACTOR", "md")
	t.Setenv("THINGS_HOST", "desktop")
	t.Setenv("THINGS_SESSION", "")
	newTitle := "renamed"
	updated, _, err := UpdateThing(conn, created.ID, UpdateParams{Title: &newTitle})
	require.NoError(t, err, "UpdateThing")
	assert.Equal(t, "claude-code/2.1", updated.CreatedBy, "created_by unchanged")
	assert.Equal(t, "lab", updated.CreatedHost, "created_host unchanged")
	assert.Equal(t, "abcd1234", updated.CreatedSession, "created_session unchanged")
	assert.Equal(t, "md", updated.UpdatedBy, "updated_by re-stamped")
	assert.Equal(t, "desktop", updated.UpdatedHost, "updated_host re-stamped")
	assert.Equal(t, "", updated.UpdatedSession, "updated_session cleared (no session)")
	assert.Equal(t, "md@desktop", updated.UpdatedIdentity, "updated_identity drops empty session")
}

// TestFormatIdentity covers the composite render for the three shapes the glance
// must distinguish: an agent write (actor@host · session), a human write
// (actor@host, no session suffix), and a legacy row with only an actor.
func TestFormatIdentity(t *testing.T) {
	assert.Equal(t, "claude-code/2.1@lab · abcd1234",
		FormatIdentity("claude-code/2.1", "lab", "abcd1234"), "agent write")
	assert.Equal(t, "md@desktop",
		FormatIdentity("md", "desktop", ""), "human write drops session suffix")
	assert.Equal(t, "md",
		FormatIdentity("md", "", ""), "legacy row: bare actor, no @host")
	assert.Equal(t, "",
		FormatIdentity("", "lab", "sess"), "no actor renders empty")
}

func updatedBy(t *testing.T, conn *sqlite.Conn, table, idCol, id string) string {
	t.Helper()
	var v string
	err := QueryRow(conn, "SELECT updated_by FROM "+table+" WHERE "+idCol+" = ?",
		func(stmt *sqlite.Stmt) error { v = stmt.ColumnText(0); return nil }, id,
	)
	require.NoError(t, err, "read updated_by")
	return v
}

func propertyUpdatedBy(t *testing.T, conn *sqlite.Conn, thingID, key string) string {
	t.Helper()
	var v string
	err := QueryRow(conn,
		"SELECT updated_by FROM properties WHERE thing_id = ? AND key = ?",
		func(stmt *sqlite.Stmt) error { v = stmt.ColumnText(0); return nil },
		thingID, key,
	)
	require.NoError(t, err, "read property updated_by")
	return v
}

func propertyDeletionStamps(t *testing.T, conn *sqlite.Conn, thingID, key string) (string, string) {
	t.Helper()
	var upd, del string
	err := QueryRow(conn,
		"SELECT updated_by, COALESCE(deleted_by, '') FROM properties WHERE thing_id = ? AND key = ?",
		func(stmt *sqlite.Stmt) error {
			upd = stmt.ColumnText(0)
			del = stmt.ColumnText(1)
			return nil
		},
		thingID, key,
	)
	require.NoError(t, err, "read property stamps")
	return upd, del
}

func edgeUpdatedBy(t *testing.T, conn *sqlite.Conn, src, tgt string, etype EdgeType) string {
	t.Helper()
	var v string
	err := QueryRow(conn,
		"SELECT updated_by FROM edges WHERE source_id = ? AND target_id = ? AND type = ?",
		func(stmt *sqlite.Stmt) error { v = stmt.ColumnText(0); return nil },
		src, tgt, etype,
	)
	require.NoError(t, err, "read edge updated_by")
	return v
}

func edgeDeletionStamps(t *testing.T, conn *sqlite.Conn, src, tgt string, etype EdgeType) (string, string) {
	t.Helper()
	var upd, del string
	err := QueryRow(conn,
		"SELECT updated_by, COALESCE(deleted_by, '') FROM edges WHERE source_id = ? AND target_id = ? AND type = ?",
		func(stmt *sqlite.Stmt) error {
			upd = stmt.ColumnText(0)
			del = stmt.ColumnText(1)
			return nil
		},
		src, tgt, etype,
	)
	require.NoError(t, err, "read edge stamps")
	return upd, del
}
