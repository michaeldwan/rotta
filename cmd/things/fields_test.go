package main

import (
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/michaeldwan/things/internal/db"
	"github.com/michaeldwan/things/internal/view"
)

// children is structural — the tree always recurses and attaches it. Naming it
// in --fields must error, otherwise an agent could pass it expecting to keep the
// subtree and instead get a silent no-op (and reach for it as the one selectable
// field, the trap that flattened trees before this was fixed).
func TestTreeRejectsChildrenField(t *testing.T) {
	sel, err := resolveSelector("id,children", treeAllowed, treeDefaults)
	require.Error(t, err)
	assert.Contains(t, err.Error(), "unknown field: children")
	assert.Nil(t, sel.Paths)
}

// view.Subtree derives effective_status onto every node, but the CLI tree has
// only ever shown it on the root. renderTree drops it from descendants to hold
// that contract byte-for-byte — even under --fields all, which skips projection
// (the path most at risk, since projection would otherwise narrow it away). Both
// nodes carry a set EffectiveStatus so the child case proves deletion, not the
// omitempty tag merely leaving it out.
func TestRenderTreeKeepsEffectiveStatusOnRootOnly(t *testing.T) {
	root := &view.ForestNode{
		Thing: db.Thing{ID: "root", Title: "root", EffectiveStatus: db.EffectiveStatusReady},
		Children: []*view.ForestNode{
			{Thing: db.Thing{ID: "child", Title: "child", EffectiveStatus: db.EffectiveStatusReady}},
		},
	}

	sel, err := resolveSelector("all", treeAllowed, treeDefaults)
	require.NoError(t, err)
	require.True(t, sel.All, "the 'all' selector skips projection")

	node, err := renderTree(root, 0, sel)
	require.NoError(t, err)

	assert.Contains(t, node, "effective_status", "root keeps effective_status")
	children, ok := node["children"].([]map[string]any)
	require.True(t, ok, "children is the rendered subtree")
	require.Len(t, children, 1)
	assert.NotContains(t, children[0], "effective_status", "descendants drop effective_status")
}
