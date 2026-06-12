package tui

import (
	"testing"

	tea "github.com/charmbracelet/bubbletea"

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
	if len(p.rows) != 4 {
		t.Fatalf("rows=%d, want 4", len(p.rows))
	}
	wantIDs := []string{"a", "a1", "a2", "b"}
	for i, want := range wantIDs {
		if p.rows[i].thing.ID != want {
			t.Errorf("row %d = %s, want %s", i, p.rows[i].thing.ID, want)
		}
	}
}

func TestTreeCursorMovement(t *testing.T) {
	forest := []*db.TreeNode{
		mkNode("a", "A"),
		mkNode("b", "B"),
		mkNode("c", "C"),
	}
	p := newTree(t, forest)
	if p.SelectedID() != "a" {
		t.Fatalf("initial selection = %s, want a", p.SelectedID())
	}
	p, _ = p.Update(keypress("j"))
	if p.SelectedID() != "b" {
		t.Errorf("after j: %s, want b", p.SelectedID())
	}
	p, _ = p.Update(keypress("j"))
	p, _ = p.Update(keypress("j")) // bottom, no overflow
	if p.SelectedID() != "c" {
		t.Errorf("at bottom: %s, want c", p.SelectedID())
	}
	p, _ = p.Update(keypress("k"))
	if p.SelectedID() != "b" {
		t.Errorf("after k: %s, want b", p.SelectedID())
	}
}

func TestTreeExpandCollapse(t *testing.T) {
	forest := []*db.TreeNode{
		mkNode("a", "A",
			mkNode("a1", "A1"),
		),
	}
	p := newTree(t, forest)
	if len(p.rows) != 2 {
		t.Fatalf("initial rows=%d, want 2 (expanded by default)", len(p.rows))
	}
	// Collapse "a".
	p, _ = p.Update(keypress("h"))
	if len(p.rows) != 1 {
		t.Errorf("after h on parent: rows=%d, want 1", len(p.rows))
	}
	// Expand again with enter.
	p, _ = p.Update(keypress("enter"))
	if len(p.rows) != 2 {
		t.Errorf("after enter: rows=%d, want 2", len(p.rows))
	}
}

func TestTreeHAscendsToParent(t *testing.T) {
	forest := []*db.TreeNode{
		mkNode("a", "A",
			mkNode("a1", "A1"),
		),
	}
	p := newTree(t, forest)
	p, _ = p.Update(keypress("j")) // cursor on a1
	if p.SelectedID() != "a1" {
		t.Fatalf("setup: cursor=%s", p.SelectedID())
	}
	p, _ = p.Update(keypress("h")) // h on leaf ascends to parent
	if p.SelectedID() != "a" {
		t.Errorf("after h on leaf: %s, want a", p.SelectedID())
	}
}

func TestTreePreservesSelectionAcrossRefresh(t *testing.T) {
	forest := []*db.TreeNode{
		mkNode("a", "A"), mkNode("b", "B"),
	}
	p := newTree(t, forest)
	p, _ = p.Update(keypress("j"))
	if p.SelectedID() != "b" {
		t.Fatalf("setup: %s", p.SelectedID())
	}
	// Simulate data refresh: same forest replayed.
	p.SetForest(forest)
	if p.SelectedID() != "b" {
		t.Errorf("selection lost across refresh: %s", p.SelectedID())
	}
	// Now refresh with b removed; selection should fall back to a.
	p.SetForest([]*db.TreeNode{mkNode("a", "A")})
	if p.SelectedID() != "a" {
		t.Errorf("after deletion of selected: %s, want a", p.SelectedID())
	}
}

func TestTreeEmitsSelectionChanged(t *testing.T) {
	forest := []*db.TreeNode{
		mkNode("a", "A"), mkNode("b", "B"),
	}
	p := newTree(t, forest)
	_, cmd := p.Update(keypress("j"))
	if cmd == nil {
		t.Fatal("expected SelectionChangedMsg command")
	}
	msg := cmd()
	sc, ok := msg.(SelectionChangedMsg)
	if !ok {
		t.Fatalf("got %T, want SelectionChangedMsg", msg)
	}
	if sc.ID != "b" {
		t.Errorf("emitted ID = %s, want b", sc.ID)
	}
}
