package tui

import (
	"testing"

	tea "github.com/charmbracelet/bubbletea"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/michaeldwan/things/internal/db"
)

func mkNode(id, title string, children ...*db.TreeNode) *db.TreeNode {
	return &db.TreeNode{
		Thing:    db.Thing{ID: id, Title: title, Status: "observed"},
		Children: children,
	}
}

func newTree(t *testing.T, forest []*db.TreeNode) TreePanel {
	t.Helper()
	p := NewTreePanel(DefaultStyles(), DefaultKeyMap())
	p.SetSize(80, 100)
	p.SetForest(forest)
	return p
}

func keypress(s string) tea.KeyMsg {
	// Use the simplest constructor: KeyMsg behavior depends on String(), and
	// for single runes the Type and Runes encoding is enough.
	switch s {
	case "j":
		return tea.KeyMsg{Type: tea.KeyRunes, Runes: []rune{'j'}}
	case "k":
		return tea.KeyMsg{Type: tea.KeyRunes, Runes: []rune{'k'}}
	case "h":
		return tea.KeyMsg{Type: tea.KeyRunes, Runes: []rune{'h'}}
	case "l":
		return tea.KeyMsg{Type: tea.KeyRunes, Runes: []rune{'l'}}
	case "enter":
		return tea.KeyMsg{Type: tea.KeyEnter}
	}
	return tea.KeyMsg{}
}

func TestTreeFlattenSimple(t *testing.T) {
	forest := []*db.TreeNode{
		mkNode("a", "A",
			mkNode("a1", "A1"),
			mkNode("a2", "A2"),
		),
		mkNode("b", "B"),
	}
	p := newTree(t, forest)
	require.Len(t, p.rows, 4)
	wantIDs := []string{"a", "a1", "a2", "b"}
	for i, want := range wantIDs {
		assert.Equal(t, want, p.rows[i].thing.ID, "row %d", i)
	}
}

func TestTreeCursorMovement(t *testing.T) {
	forest := []*db.TreeNode{
		mkNode("a", "A"),
		mkNode("b", "B"),
		mkNode("c", "C"),
	}
	p := newTree(t, forest)
	require.Equal(t, "a", p.SelectedID(), "initial selection")
	p, _ = p.Update(keypress("j"))
	assert.Equal(t, "b", p.SelectedID(), "after j")
	p, _ = p.Update(keypress("j"))
	p, _ = p.Update(keypress("j")) // bottom, no overflow
	assert.Equal(t, "c", p.SelectedID(), "at bottom")
	p, _ = p.Update(keypress("k"))
	assert.Equal(t, "b", p.SelectedID(), "after k")
}

func TestTreeExpandCollapse(t *testing.T) {
	forest := []*db.TreeNode{
		mkNode("a", "A",
			mkNode("a1", "A1"),
		),
	}
	p := newTree(t, forest)
	require.Len(t, p.rows, 2, "initial rows (expanded by default)")
	// Collapse "a".
	p, _ = p.Update(keypress("h"))
	assert.Len(t, p.rows, 1, "after h on parent")
	// Expand again with enter.
	p, _ = p.Update(keypress("enter"))
	assert.Len(t, p.rows, 2, "after enter")
}

func TestTreeHAscendsToParent(t *testing.T) {
	forest := []*db.TreeNode{
		mkNode("a", "A",
			mkNode("a1", "A1"),
		),
	}
	p := newTree(t, forest)
	p, _ = p.Update(keypress("j")) // cursor on a1
	require.Equal(t, "a1", p.SelectedID(), "setup: cursor")
	p, _ = p.Update(keypress("h")) // h on leaf ascends to parent
	assert.Equal(t, "a", p.SelectedID(), "after h on leaf")
}

func TestTreePreservesSelectionAcrossRefresh(t *testing.T) {
	forest := []*db.TreeNode{
		mkNode("a", "A"), mkNode("b", "B"),
	}
	p := newTree(t, forest)
	p, _ = p.Update(keypress("j"))
	require.Equal(t, "b", p.SelectedID(), "setup")
	// Simulate data refresh: same forest replayed.
	p.SetForest(forest)
	assert.Equal(t, "b", p.SelectedID(), "selection lost across refresh")
	// Now refresh with b removed; selection should fall back to a.
	p.SetForest([]*db.TreeNode{mkNode("a", "A")})
	assert.Equal(t, "a", p.SelectedID(), "after deletion of selected")
}

func TestTreeEmitsSelectionChanged(t *testing.T) {
	forest := []*db.TreeNode{
		mkNode("a", "A"), mkNode("b", "B"),
	}
	p := newTree(t, forest)
	_, cmd := p.Update(keypress("j"))
	require.NotNil(t, cmd, "expected SelectionChangedMsg command")
	msg := cmd()
	sc, ok := msg.(SelectionChangedMsg)
	require.True(t, ok, "got %T, want SelectionChangedMsg", msg)
	assert.Equal(t, "b", sc.ID, "emitted ID")
}
