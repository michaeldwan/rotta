package view

import (
	"encoding/json"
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

func childOf(t *testing.T, conn *sqlite.Conn, childID, parentID string) {
	t.Helper()
	_, err := db.CreateEdge(conn, childID, parentID, db.CreateEdgeParams{Type: db.EdgeTypeChildOf})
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

func TestForestDerivesEffectiveStatus(t *testing.T) {
	conn := testConn(t)

	// An active thing reads as effective_status `active` — in-flight, not pickable.
	// The forest folds this derivation onto every node's Thing.
	mkThing(t, conn, db.CreateParams{Title: "lonely", Status: db.StatusActive, Outcome: "ship it", Message: "x"})

	forest, err := Forest(conn, nil)
	require.NoError(t, err)
	require.Len(t, forest, 1)
	assert.Equal(t, db.EffectiveStatusActive, forest[0].Thing.EffectiveStatus,
		"an active root mirrors to effective_status active")
}

func TestForestScopeGatesAtRoot(t *testing.T) {
	conn := testConn(t)

	alphaScope := map[string]json.RawMessage{"scope": json.RawMessage(`["proj/alpha"]`)}
	betaScope := map[string]json.RawMessage{"scope": json.RawMessage(`["proj/beta"]`)}
	alpha := mkThing(t, conn, db.CreateParams{Title: "alpha root", Properties: alphaScope})
	// Child carries a different scope; it still comes back under its alpha root,
	// since scope gates at the root, not per descendant.
	child := mkThing(t, conn, db.CreateParams{Title: "alpha child", Properties: betaScope})
	childOf(t, conn, child.ID, alpha.ID)
	mkThing(t, conn, db.CreateParams{Title: "beta root", Properties: betaScope})

	forest, err := Forest(conn, []string{"proj/alpha"})
	require.NoError(t, err)
	require.Len(t, forest, 1, "only the alpha root matches the scope")
	assert.Equal(t, alpha.ID, forest[0].Thing.ID)
	require.Len(t, forest[0].Children, 1, "the root's subtree comes intact")
	assert.Equal(t, child.ID, forest[0].Children[0].Thing.ID)
}
