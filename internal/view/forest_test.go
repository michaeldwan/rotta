package view

import (
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"zombiezen.com/go/sqlite"

	"github.com/michaeldwan/things/internal/db"
)

func mkThing(t *testing.T, conn *sqlite.Conn, p db.CreateParams) db.Thing {
	t.Helper()
	thing, err := db.CreateThing(conn, p)
	require.NoError(t, err)
	return thing
}

// mkCommitted creates a thing carrying an approved goal — committed work whose
// frontier derives from the actionable branch (ready when nothing holds it
// open), the replacement for the old hand-set status=planned.
func mkCommitted(t *testing.T, conn *sqlite.Conn, p db.CreateParams) db.Thing {
	t.Helper()
	if len(p.Goals) == 0 {
		p.Goals = []db.GoalDeclaration{{Outcome: p.Title, Verification: "verified"}}
	}
	thing := mkThing(t, conn, p)
	for _, g := range thing.Goals {
		_, err := db.CreateStamp(conn, g.ID, db.CreateStampParams{Verdict: db.VerdictApproved})
		require.NoError(t, err)
	}
	return thing
}

func childOf(t *testing.T, conn *sqlite.Conn, childID, parentID string) {
	t.Helper()
	_, err := db.CreateEdge(conn, childID, parentID, db.CreateEdgeParams{Type: db.EdgeTypeChildOf})
	require.NoError(t, err)
}

func blocks(t *testing.T, conn *sqlite.Conn, blockerID, targetID string) {
	t.Helper()
	_, err := db.CreateEdge(conn, blockerID, targetID, db.CreateEdgeParams{Type: db.EdgeTypeBlocks})
	require.NoError(t, err)
}

func TestForestNests(t *testing.T) {
	conn := testConn(t)

	// plan
	// ├── a
	// └── b
	//     └── c
	// The forest composes the child_of subtree under the single root; each node
	// carries its own ordered children.
	plan := mkThing(t, conn, db.CreateParams{Title: "plan"})
	a := mkThing(t, conn, db.CreateParams{Title: "a"})
	b := mkThing(t, conn, db.CreateParams{Title: "b"})
	c := mkThing(t, conn, db.CreateParams{Title: "c"})
	childOf(t, conn, a.ID, plan.ID)
	childOf(t, conn, b.ID, plan.ID)
	childOf(t, conn, c.ID, b.ID)

	forest, err := Forest(conn, nil)
	require.NoError(t, err)
	require.Len(t, forest, 1, "the plan is the only root")
	root := forest[0]
	assert.Equal(t, plan.ID, root.Thing.ID)
	require.Len(t, root.Children, 2, "plan has two direct children")

	byID := map[string]*ForestNode{}
	for _, child := range root.Children {
		byID[child.Thing.ID] = child
	}
	require.Contains(t, byID, a.ID)
	assert.Empty(t, byID[a.ID].Children, "leaf a has no children")
	require.Contains(t, byID, b.ID)
	require.Len(t, byID[b.ID].Children, 1, "b has one child (c)")
	assert.Equal(t, c.ID, byID[b.ID].Children[0].Thing.ID)
}

func TestForestReturnsMultipleRootsWithSubtrees(t *testing.T) {
	conn := testConn(t)

	// Two roots, each with its own subtree. Both come back, each carrying its
	// composed children. The two roots share a created_at ms, so the random id
	// tiebreak — not insertion order — decides their position; assert each root's
	// subtree by id rather than by slice position.
	//   first        second
	//   └── fa       └── sa
	first := mkThing(t, conn, db.CreateParams{Title: "first"})
	fa := mkThing(t, conn, db.CreateParams{Title: "fa"})
	childOf(t, conn, fa.ID, first.ID)
	second := mkThing(t, conn, db.CreateParams{Title: "second"})
	sa := mkThing(t, conn, db.CreateParams{Title: "sa"})
	childOf(t, conn, sa.ID, second.ID)

	forest, err := Forest(conn, nil)
	require.NoError(t, err)
	require.Len(t, forest, 2, "both roots come back")

	byID := map[string]*ForestNode{}
	for _, root := range forest {
		byID[root.Thing.ID] = root
	}
	require.Contains(t, byID, first.ID)
	require.Len(t, byID[first.ID].Children, 1, "first's subtree comes with it")
	assert.Equal(t, fa.ID, byID[first.ID].Children[0].Thing.ID)
	require.Contains(t, byID, second.ID)
	require.Len(t, byID[second.ID].Children, 1, "second's subtree comes with it")
	assert.Equal(t, sa.ID, byID[second.ID].Children[0].Thing.ID)
}

func TestSubtreeDepthCapPrunesChildren(t *testing.T) {
	conn := testConn(t)

	// root → child → grandchild. With maxDepth 1 the walk stops after the root's
	// direct children, so the boundary node (child, at the cap) has no Children —
	// it gates the round-trips, not just the output (Subtree's doc comment).
	root := mkThing(t, conn, db.CreateParams{Title: "root"})
	child := mkThing(t, conn, db.CreateParams{Title: "child"})
	grandchild := mkThing(t, conn, db.CreateParams{Title: "grandchild"})
	childOf(t, conn, child.ID, root.ID)
	childOf(t, conn, grandchild.ID, child.ID)

	node, err := Subtree(conn, root, 1)
	require.NoError(t, err)
	require.Len(t, node.Children, 1, "root's direct child is included")
	boundary := node.Children[0]
	assert.Equal(t, child.ID, boundary.Thing.ID)
	assert.Empty(t, boundary.Children, "the depth cap prunes the boundary node's children")
}

func TestForestDerivesFrontier(t *testing.T) {
	conn := testConn(t)

	// An observed thing has no goal and no addressers, so its frontier mirrors
	// its status. The forest folds this derivation onto every node's Thing.
	mkThing(t, conn, db.CreateParams{Title: "lonely", Status: db.StatusObserved})

	forest, err := Forest(conn, nil)
	require.NoError(t, err)
	require.Len(t, forest, 1)
	assert.Equal(t, db.Frontier("observed"), forest[0].Thing.Frontier,
		"an observed root mirrors to frontier observed")
}

func childTitles(node *ForestNode) []string {
	out := make([]string, len(node.Children))
	for i, c := range node.Children {
		out[i] = c.Thing.Title
	}
	return out
}

func TestForestSortBuckets(t *testing.T) {
	conn := testConn(t)

	// Committed work (the ready bucket) sorts above everything else (here bare
	// observed). Created in scrambled order so the bucket sort — not creation
	// order — is what orders them.
	plan := mkThing(t, conn, db.CreateParams{Title: "plan"})
	observed := mkThing(t, conn, db.CreateParams{Title: "observed", Status: db.StatusObserved})
	committed := mkCommitted(t, conn, db.CreateParams{Title: "committed"})
	for _, c := range []db.Thing{observed, committed} {
		childOf(t, conn, c.ID, plan.ID)
	}

	node, err := Subtree(conn, plan, 0)
	require.NoError(t, err)
	assert.Equal(t, []string{"committed", "observed"}, childTitles(node),
		"committed (ready) > other, regardless of creation order")
}

func TestForestSortPlanFloatsByReadyDescendant(t *testing.T) {
	conn := testConn(t)

	// A plan whose own frontier is unremarkable (goalless observed) but which
	// contains a deeply nested ready task must float above a standalone observed
	// thing: subtree-max ranks the plan by its hottest descendant, and the
	// subtree comes with it intact.
	//   root
	//   ├── plan (observed) → mid (observed) → task (ready: approved goal)
	//   └── solo (observed)
	root := mkThing(t, conn, db.CreateParams{Title: "root"})
	plan := mkThing(t, conn, db.CreateParams{Title: "plan", Status: db.StatusObserved})
	mid := mkThing(t, conn, db.CreateParams{Title: "mid", Status: db.StatusObserved})
	task := mkCommitted(t, conn, db.CreateParams{Title: "task"})
	solo := mkThing(t, conn, db.CreateParams{Title: "solo", Status: db.StatusObserved})
	childOf(t, conn, plan.ID, root.ID)
	childOf(t, conn, mid.ID, plan.ID)
	childOf(t, conn, task.ID, mid.ID)
	childOf(t, conn, solo.ID, root.ID)

	node, err := Subtree(conn, root, 0)
	require.NoError(t, err)
	assert.Equal(t, []string{"plan", "solo"}, childTitles(node),
		"the plan floats above the standalone observed thing via its ready descendant")
	require.Len(t, node.Children[0].Children, 1, "the plan's subtree comes with it")
	assert.Equal(t, "mid", node.Children[0].Children[0].Thing.Title)
}

func TestForestSortPriorityTiebreakWithinBucket(t *testing.T) {
	conn := testConn(t)

	// Within one actionability bucket (both committed), priority descending
	// breaks the tie: 1 sorts above -1.
	hiP, loP := 1, -1
	plan := mkThing(t, conn, db.CreateParams{Title: "plan"})
	lo := mkCommitted(t, conn, db.CreateParams{Title: "lo", Priority: &loP})
	hi := mkCommitted(t, conn, db.CreateParams{Title: "hi", Priority: &hiP})
	childOf(t, conn, lo.ID, plan.ID)
	childOf(t, conn, hi.ID, plan.ID)

	node, err := Subtree(conn, plan, 0)
	require.NoError(t, err)
	assert.Equal(t, []string{"hi", "lo"}, childTitles(node),
		"higher priority sorts first within a bucket")
}

func TestActionabilityRank(t *testing.T) {
	// Pin every frontier value to its bucket. The loop is over db.Frontiers(),
	// so a new frontier added to db (and absent from want) fails this test
	// rather than silently defaulting to rankOther. The actionable-branch
	// values — ready, blocked, reviewable — are the hottest bucket (committed
	// work, even when held open); everything else orders below. claimed is not
	// a frontier value (Thing.Claimed is a separate signal), so it has no entry
	// here.
	want := map[db.Frontier]int{
		db.FrontierReady:               rankReady,
		db.FrontierBlocked:             rankReady,
		db.FrontierReviewable:          rankReady,
		db.Frontier(db.StatusObserved): rankOther,
		db.Frontier(db.StatusDone):     rankOther,
		db.Frontier(db.StatusCanceled): rankOther,
	}
	for _, f := range db.Frontiers() {
		frontier := db.Frontier(f)
		bucket, ok := want[frontier]
		require.Truef(t, ok, "frontier %q has no expected bucket — add it to want (and to "+
			"actionabilityRank if it should rank above rankOther)", frontier)
		assert.Equalf(t, bucket, actionabilityRank(db.Thing{Frontier: frontier}), "rank of frontier %q", frontier)
	}
}

func TestSortForestNodesTiebreaks(t *testing.T) {
	// With the actionability bucket tied (all subtreeRank 0), the tiebreak legs
	// decide: priority descending, then created_at ascending, then id ascending.
	mk := func(id string, priority int, createdAt string) *ForestNode {
		return &ForestNode{Thing: db.Thing{ID: id, Priority: priority, CreatedAt: createdAt}}
	}

	// Priority dominates created_at/id.
	byPriority := []*ForestNode{
		mk("late-lo", -1, "2026-06-16T00:00:00Z"),
		mk("early-hi", 1, "2026-06-15T00:00:00Z"),
		mk("mid", 0, "2026-06-15T00:00:00Z"),
	}
	sortForestNodes(byPriority)
	assert.Equal(t, []string{"early-hi", "mid", "late-lo"},
		[]string{byPriority[0].Thing.ID, byPriority[1].Thing.ID, byPriority[2].Thing.ID},
		"priority descending dominates the tiebreak")

	// Same priority: created_at ascending, then id ascending for same created_at.
	ts := "2026-06-15T00:00:00Z"
	byTime := []*ForestNode{
		mk("late", 0, "2026-06-16T00:00:00Z"),
		mk("02bbb", 0, ts),
		mk("01aaa", 0, ts),
	}
	sortForestNodes(byTime)
	assert.Equal(t, []string{"01aaa", "02bbb", "late"},
		[]string{byTime[0].Thing.ID, byTime[1].Thing.ID, byTime[2].Thing.ID},
		"created_at ascending, then id ascending breaks the remaining tie")
}

func TestForestSortsChildrenRecursively(t *testing.T) {
	conn := testConn(t)

	// A nested plan whose own children have mixed frontiers; the sort applies at
	// every level of the tree, not just the root's immediate children. The
	// blocked-child pins the ranking actionabilityRank documents: it is
	// committed work with an open blocker, so its frontier reads `blocked`, yet
	// it still ranks rankReady — above the goalless observed child (rankOther),
	// not down in the cold bucket.
	root := mkThing(t, conn, db.CreateParams{Title: "root"})
	nested := mkCommitted(t, conn, db.CreateParams{Title: "nested"})
	childOf(t, conn, nested.ID, root.ID)

	coldChild := mkThing(t, conn, db.CreateParams{Title: "cold-child", Status: db.StatusObserved})
	blockedChild := mkCommitted(t, conn, db.CreateParams{Title: "blocked-child"})
	blocker := mkCommitted(t, conn, db.CreateParams{Title: "blocker"})

	childOf(t, conn, coldChild.ID, nested.ID)
	childOf(t, conn, blockedChild.ID, nested.ID)
	blocks(t, conn, blocker.ID, blockedChild.ID)

	node, err := Subtree(conn, root, 0)
	require.NoError(t, err)
	require.Len(t, node.Children, 1)
	nestedChildren := node.Children[0].Children
	require.Len(t, nestedChildren, 2)
	assert.Equal(t, "blocked-child", nestedChildren[0].Thing.Title,
		"a blocked (frontier) committed child ranks rankReady, above the observed child")
	assert.Equal(t, "cold-child", nestedChildren[1].Thing.Title)
}

func TestForestScopeGatesAtRoot(t *testing.T) {
	conn := testConn(t)

	alpha := mkThing(t, conn, db.CreateParams{Title: "alpha root", Scopes: []string{"project:alpha"}})
	// Child carries a different scope; it still comes back under its alpha root,
	// since scope gates at the root, not per descendant.
	child := mkThing(t, conn, db.CreateParams{Title: "alpha child", Scopes: []string{"project:beta"}})
	childOf(t, conn, child.ID, alpha.ID)
	mkThing(t, conn, db.CreateParams{Title: "beta root", Scopes: []string{"project:beta"}})

	forest, err := Forest(conn, []string{"project:alpha"})
	require.NoError(t, err)
	require.Len(t, forest, 1, "only the alpha root matches the scope")
	assert.Equal(t, alpha.ID, forest[0].Thing.ID)
	require.Len(t, forest[0].Children, 1, "the root's subtree comes intact")
	assert.Equal(t, child.ID, forest[0].Children[0].Thing.ID)
}
