package main

import (
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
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
