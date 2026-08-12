package db

import (
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"zombiezen.com/go/sqlite"
)

// insertClosureThing inserts a bare thing with a controlled status and
// created_at so a test can build a child_of tree with a deterministic order.
// It writes directly rather than through CreateThing to sidestep the
// outcome/message gates that a terminal status would otherwise demand.
func insertClosureThing(t *testing.T, conn *sqlite.Conn, id string, status Status, createdAt int64) {
	t.Helper()
	require.NoError(t, Exec(conn,
		"INSERT INTO things (id, title, status, type, created_at, updated_at) VALUES (?, ?, ?, 'note', ?, ?)",
		id, "title "+id, string(status), createdAt, createdAt,
	))
}

func ids(ds []ClosureDescendant) []string {
	out := make([]string, len(ds))
	for i, d := range ds {
		out[i] = d.ID
	}
	return out
}

// A nested child_of tree returns every live descendant, deterministically
// ordered (created_at ascending here), all classified eligible.
func TestAnalyzeChildClosureNestedTree(t *testing.T) {
	_, conn := connForTest(t)

	insertClosureThing(t, conn, "root", StatusOpen, 100)
	insertClosureThing(t, conn, "a", StatusOpen, 200)
	insertClosureThing(t, conn, "b", StatusOpen, 300)
	insertClosureThing(t, conn, "a1", StatusOpen, 400)
	insertClosureThing(t, conn, "a2", StatusOpen, 500)
	link(t, conn, "a", "root", EdgeTypeChildOf)
	link(t, conn, "b", "root", EdgeTypeChildOf)
	link(t, conn, "a1", "a", EdgeTypeChildOf)
	link(t, conn, "a2", "a", EdgeTypeChildOf)

	got, err := AnalyzeChildClosure(conn, "root")
	require.NoError(t, err)

	assert.Equal(t, []string{"a", "b", "a1", "a2"}, ids(got.EligibleDescendants),
		"all descendants eligible, ordered by created_at")
	assert.Equal(t, []string{"a", "b", "a1", "a2"}, ids(got.OpenDescendants),
		"all descendants are open (non-terminal)")
	assert.Empty(t, got.PreservedBoundaryDescendants)

	// Deterministic: a second call returns the same order.
	again, err := AnalyzeChildClosure(conn, "root")
	require.NoError(t, err)
	assert.Equal(t, ids(got.EligibleDescendants), ids(again.EligibleDescendants))
}

// A terminal descendant is eligible but not counted among open descendants, so
// a terminal-transition guard reads it as already closed, not stranded work.
func TestAnalyzeChildClosureTerminalNotOpen(t *testing.T) {
	_, conn := connForTest(t)

	insertClosureThing(t, conn, "root", StatusOpen, 100)
	insertClosureThing(t, conn, "open", StatusOpen, 200)
	insertClosureThing(t, conn, "closed", StatusDone, 300)
	insertClosureThing(t, conn, "canceled", StatusCanceled, 400)
	link(t, conn, "open", "root", EdgeTypeChildOf)
	link(t, conn, "closed", "root", EdgeTypeChildOf)
	link(t, conn, "canceled", "root", EdgeTypeChildOf)

	got, err := AnalyzeChildClosure(conn, "root")
	require.NoError(t, err)

	assert.Equal(t, []string{"open", "closed", "canceled"}, ids(got.EligibleDescendants),
		"terminal descendants are still inside the closing subtree")
	assert.Equal(t, []string{"open"}, ids(got.OpenDescendants),
		"only the non-terminal descendant is open")
}

// A descendant with a second live parent outside the closing subtree is a
// preserved boundary descendant, and the cascade does not walk through it to its
// own children.
func TestAnalyzeChildClosurePreservedBoundary(t *testing.T) {
	_, conn := connForTest(t)

	insertClosureThing(t, conn, "root", StatusOpen, 100)
	insertClosureThing(t, conn, "outside", StatusOpen, 110)
	insertClosureThing(t, conn, "shared", StatusOpen, 200)
	insertClosureThing(t, conn, "under-shared", StatusOpen, 300)
	insertClosureThing(t, conn, "plain", StatusOpen, 400)
	// shared has two live parents: root (inside) and outside (outside the subtree).
	link(t, conn, "shared", "root", EdgeTypeChildOf)
	link(t, conn, "shared", "outside", EdgeTypeChildOf)
	link(t, conn, "under-shared", "shared", EdgeTypeChildOf)
	link(t, conn, "plain", "root", EdgeTypeChildOf)

	got, err := AnalyzeChildClosure(conn, "root")
	require.NoError(t, err)

	assert.Equal(t, []string{"plain"}, ids(got.EligibleDescendants),
		"only the single-parent child is eligible")
	assert.Equal(t, []string{"plain"}, ids(got.OpenDescendants))
	assert.Equal(t, []string{"shared"}, ids(got.PreservedBoundaryDescendants),
		"the two-parent child is a preserved boundary descendant")
	// under-shared is reachable only through the boundary, so the cascade never
	// walks to it: it is neither eligible nor reported.
	assert.NotContains(t, ids(got.EligibleDescendants), "under-shared")
	assert.NotContains(t, ids(got.PreservedBoundaryDescendants), "under-shared")
}

// AllOpenDescendants reports every open descendant reachable from the root,
// unfiltered by subtree membership: a boundary descendant held out by an
// outside parent is still counted, and so is one reachable only past that
// boundary — unlike OpenDescendants and PreservedBoundaryDescendants, which
// both stop at the boundary.
func TestAnalyzeChildClosureAllOpenDescendantsCrossesBoundary(t *testing.T) {
	_, conn := connForTest(t)

	insertClosureThing(t, conn, "root", StatusOpen, 100)
	insertClosureThing(t, conn, "outside", StatusOpen, 110)
	insertClosureThing(t, conn, "shared", StatusOpen, 200)
	insertClosureThing(t, conn, "under-shared", StatusOpen, 300)
	insertClosureThing(t, conn, "plain", StatusOpen, 400)
	insertClosureThing(t, conn, "done-plain", StatusDone, 500)
	link(t, conn, "shared", "root", EdgeTypeChildOf)
	link(t, conn, "shared", "outside", EdgeTypeChildOf)
	link(t, conn, "under-shared", "shared", EdgeTypeChildOf)
	link(t, conn, "plain", "root", EdgeTypeChildOf)
	link(t, conn, "done-plain", "root", EdgeTypeChildOf)

	got, err := AnalyzeChildClosure(conn, "root")
	require.NoError(t, err)

	assert.ElementsMatch(t, []string{"plain", "shared", "under-shared"}, ids(got.AllOpenDescendants),
		"every open descendant reachable from root, boundary or past it, terminal ones excluded")
	// The narrower fields keep their existing, boundary-stopping behavior:
	// shared is held out at the boundary and done-plain is terminal, so only
	// plain is both eligible and open.
	assert.Equal(t, []string{"plain"}, ids(got.OpenDescendants))
}

// Tombstoned things and tombstoned child_of edges are invisible to the walk.
func TestAnalyzeChildClosureIgnoresTombstones(t *testing.T) {
	_, conn := connForTest(t)

	insertClosureThing(t, conn, "root", StatusOpen, 100)
	insertClosureThing(t, conn, "live", StatusOpen, 200)
	insertClosureThing(t, conn, "gone-thing", StatusOpen, 300)
	insertClosureThing(t, conn, "severed", StatusOpen, 400)
	link(t, conn, "live", "root", EdgeTypeChildOf)
	link(t, conn, "gone-thing", "root", EdgeTypeChildOf)
	link(t, conn, "severed", "root", EdgeTypeChildOf)

	// Tombstone one descendant thing.
	require.NoError(t, Exec(conn,
		"UPDATE things SET deleted_at = ? WHERE id = ?", int64(999), "gone-thing"))
	// Tombstone the child_of edge holding `severed` under root.
	_, err := DeleteEdge(conn, "severed", "root", DeleteEdgeParams{Type: EdgeTypeChildOf})
	require.NoError(t, err)

	got, err := AnalyzeChildClosure(conn, "root")
	require.NoError(t, err)

	assert.Equal(t, []string{"live"}, ids(got.EligibleDescendants),
		"tombstoned thing and severed edge are both ignored")
}

// A root with no descendants yields empty lists, not an error.
func TestAnalyzeChildClosureNoDescendants(t *testing.T) {
	_, conn := connForTest(t)

	insertClosureThing(t, conn, "root", StatusOpen, 100)

	got, err := AnalyzeChildClosure(conn, "root")
	require.NoError(t, err)
	assert.Equal(t, "root", got.Root)
	assert.Empty(t, got.EligibleDescendants)
	assert.Empty(t, got.OpenDescendants)
	assert.Empty(t, got.PreservedBoundaryDescendants)
}

// A descendant reachable by two paths that are both inside the subtree (a
// diamond) is eligible and appears once.
func TestAnalyzeChildClosureDiamond(t *testing.T) {
	_, conn := connForTest(t)

	insertClosureThing(t, conn, "root", StatusOpen, 100)
	insertClosureThing(t, conn, "a", StatusOpen, 200)
	insertClosureThing(t, conn, "b", StatusOpen, 300)
	insertClosureThing(t, conn, "c", StatusOpen, 400)
	link(t, conn, "a", "root", EdgeTypeChildOf)
	link(t, conn, "b", "root", EdgeTypeChildOf)
	link(t, conn, "c", "a", EdgeTypeChildOf)
	link(t, conn, "c", "b", EdgeTypeChildOf)

	got, err := AnalyzeChildClosure(conn, "root")
	require.NoError(t, err)

	assert.Equal(t, []string{"a", "b", "c"}, ids(got.EligibleDescendants),
		"the shared child is eligible and listed once")
	assert.Empty(t, got.PreservedBoundaryDescendants)
}

// Eligibility is a fixpoint, not a single ordered pass: a descendant ordered
// ahead of its own eligible parent still ends up eligible. Here the grandchild
// `g` sorts before its parent `mid` (lower created_at), so a one-pass scan in id
// order would see `g` before `mid` joined the subtree and misclassify it.
func TestAnalyzeChildClosureFixpointMultiPass(t *testing.T) {
	_, conn := connForTest(t)

	insertClosureThing(t, conn, "root", StatusOpen, 100)
	insertClosureThing(t, conn, "g", StatusOpen, 200)
	insertClosureThing(t, conn, "mid", StatusOpen, 300)
	link(t, conn, "mid", "root", EdgeTypeChildOf)
	link(t, conn, "g", "mid", EdgeTypeChildOf)

	got, err := AnalyzeChildClosure(conn, "root")
	require.NoError(t, err)

	assert.Equal(t, []string{"g", "mid"}, ids(got.EligibleDescendants),
		"grandchild ordered before its parent is still eligible")
	assert.Empty(t, got.PreservedBoundaryDescendants)
}

// The carried id/title/status let a caller build output without re-querying.
// insertClosureThing writes every row as type note, so that's what a caller
// building on this fixture reads back.
func TestAnalyzeChildClosureCarriesRowData(t *testing.T) {
	_, conn := connForTest(t)

	insertClosureThing(t, conn, "root", StatusOpen, 100)
	insertClosureThing(t, conn, "child", StatusOpen, 200)
	link(t, conn, "child", "root", EdgeTypeChildOf)

	got, err := AnalyzeChildClosure(conn, "root")
	require.NoError(t, err)
	require.Len(t, got.EligibleDescendants, 1)
	d := got.EligibleDescendants[0]
	assert.Equal(t, "child", d.ID)
	assert.Equal(t, "title child", d.Title)
	assert.Equal(t, StatusOpen, d.Status)
	assert.Equal(t, TypeNote, d.Type)
}

// The closure carries each descendant's own type, not just its id/title/
// status — a task descendant and a note descendant are distinguishable
// without a re-query.
func TestAnalyzeChildClosureCarriesType(t *testing.T) {
	_, conn := connForTest(t)

	plan := mkThing(t, conn, "container plan")
	task := mkTask(t, conn, "a step", plan.ID)
	note := mkNote(t, conn, "an observation")
	link(t, conn, note.ID, plan.ID, EdgeTypeChildOf)

	got, err := AnalyzeChildClosure(conn, plan.ID)
	require.NoError(t, err)

	byID := make(map[string]ClosureDescendant, len(got.EligibleDescendants))
	for _, d := range got.EligibleDescendants {
		byID[d.ID] = d
	}
	require.Contains(t, byID, task.ID)
	require.Contains(t, byID, note.ID)
	assert.Equal(t, TypeTask, byID[task.ID].Type)
	assert.Equal(t, TypeNote, byID[note.ID].Type)
}
