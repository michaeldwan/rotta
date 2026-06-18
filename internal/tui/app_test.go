package tui

import (
	"context"
	"strings"
	"testing"

	tea "github.com/charmbracelet/bubbletea"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/michaeldwan/things/internal/db"
)

// newSizedModel returns a Model laid out at the given window size, with a small
// forest loaded so the panes have content.
func newSizedModel(t *testing.T, w, h int, scopeLabel string) Model {
	t.Helper()
	m := New(context.TODO(), nil, scopeLabel)
	updated, _ := m.Update(tea.WindowSizeMsg{Width: w, Height: h})
	m = updated.(Model)
	m.tree.SetForest([]*db.TreeNode{
		{Thing: db.Thing{ID: "a", Title: "Alpha", Status: "active"}},
		{Thing: db.Thing{ID: "b", Title: "Beta", Status: "done"}},
	})
	return m
}

func TestViewRendersHeaderWithScopeAndHints(t *testing.T) {
	m := newSizedModel(t, 220, 24, "github.com/michaeldwan/agent-tasks")
	out := stripANSI(m.View())
	require.NotEmpty(t, out)

	header, _, _ := strings.Cut(out, "\n")
	assert.Contains(t, header, "project: github.com/michaeldwan/agent-tasks",
		"header shows the resolved project")
	assert.Contains(t, header, "scope: all projects",
		"header shows the in-view scope honestly")
	assert.Contains(t, header, "showing: active+planned",
		"header shows the active filter state")
	assert.Contains(t, header, "find", "header shows key hints")
}

func TestViewLayoutFitsWindowHeight(t *testing.T) {
	const h = 24
	m := newSizedModel(t, 120, h, "proj")
	lines := strings.Split(m.View(), "\n")
	assert.LessOrEqual(t, len(lines), h,
		"header + panes fit within the window height")
}

func TestFocusStartsOnTree(t *testing.T) {
	m := newSizedModel(t, 120, 24, "proj")
	assert.Equal(t, focusTree, m.focus, "tree is focused on startup")
}

func TestFocusEnterMovesToDetailEscReturns(t *testing.T) {
	m := newSizedModel(t, 120, 24, "proj")

	updated, _ := m.Update(keypress("enter"))
	m = updated.(Model)
	assert.Equal(t, focusDetail, m.focus, "enter focuses the detail pane")

	updated, _ = m.Update(keypress("esc"))
	m = updated.(Model)
	assert.Equal(t, focusTree, m.focus, "esc returns focus to the tree")
}

func TestFocusTabTogglesBothDirections(t *testing.T) {
	m := newSizedModel(t, 120, 24, "proj")

	updated, _ := m.Update(keypress("tab"))
	m = updated.(Model)
	assert.Equal(t, focusDetail, m.focus, "tab tree→detail")

	updated, _ = m.Update(keypress("tab"))
	m = updated.(Model)
	assert.Equal(t, focusTree, m.focus, "tab detail→tree")
}

// j moves the tree cursor when the tree is focused, but freezes it and scrolls
// the detail when the detail is focused.
func TestFocusGatesDirectionalKeys(t *testing.T) {
	m := newSizedModel(t, 120, 24, "proj")
	// Replace the forest with two visible (active) rows so j has somewhere to go;
	// the default helper's second row is done and thus hidden.
	m.tree.SetForest([]*db.TreeNode{
		{Thing: db.Thing{ID: "a", Title: "Alpha", Status: "active"}},
		{Thing: db.Thing{ID: "b", Title: "Beta", Status: "active"}},
	})
	require.Equal(t, "a", m.tree.SelectedID(), "setup: cursor on first row")

	updated, _ := m.Update(keypress("j"))
	m = updated.(Model)
	assert.Equal(t, "b", m.tree.SelectedID(), "tree focused: j moves the cursor")

	// Focus the detail; j must no longer move the tree cursor.
	updated, _ = m.Update(keypress("enter"))
	m = updated.(Model)
	updated, _ = m.Update(keypress("j"))
	m = updated.(Model)
	assert.Equal(t, "b", m.tree.SelectedID(), "detail focused: j does not move the tree cursor")
}

// While the find overlay is open, Esc clears the find and Enter does not change
// focus.
func TestFocusKeysInertWhileFinding(t *testing.T) {
	m := newSizedModel(t, 120, 24, "proj")

	updated, _ := m.Update(keypress("/"))
	m = updated.(Model)
	require.True(t, m.tree.Finding(), "setup: find overlay open")

	updated, _ = m.Update(keypress("enter"))
	m = updated.(Model)
	assert.Equal(t, focusTree, m.focus, "enter does not change focus while finding")

	updated, _ = m.Update(keypress("esc"))
	m = updated.(Model)
	assert.False(t, m.tree.Finding(), "esc clears the find overlay")
	assert.Equal(t, focusTree, m.focus, "focus stays on the tree")
}

// findInModel opens the filter input via "/" then types each rune of query.
func findInModel(t *testing.T, m Model, query string) Model {
	t.Helper()
	updated, _ := m.Update(keypress("/"))
	m = updated.(Model)
	for _, r := range query {
		updated, _ = m.Update(keypress(string(r)))
		m = updated.(Model)
	}
	return m
}

func TestModelCommitThenNavigateThenEscClears(t *testing.T) {
	// The whole commit-and-browse flow at the app level: / focuses the input,
	// Enter commits (filter persists, focus on tree), j navigates the matches, and
	// Esc clears back to the default list since no other nav layer is active.
	m := newSizedModel(t, 120, 24, "proj")
	m.tree.SetForest([]*db.TreeNode{
		{Thing: db.Thing{ID: "a", Title: "alpha one", Status: "active"}},
		{Thing: db.Thing{ID: "b", Title: "alpha two", Status: "active"}},
		{Thing: db.Thing{ID: "c", Title: "bravo", Status: "active"}},
	})

	m = findInModel(t, m, "alpha")
	require.True(t, m.tree.Finding(), "setup: input focused while typing")

	updated, _ := m.Update(keypress("enter"))
	m = updated.(Model)
	require.False(t, m.tree.Finding(), "enter commits and blurs the input")
	require.Equal(t, "alpha", m.tree.Query(), "filter persists after commit")
	require.Equal(t, focusTree, m.focus, "focus stays on the tree after commit")
	require.Equal(t, []string{"a", "b"}, rowIDs(m.tree), "filtered to the matches")

	updated, _ = m.Update(keypress("j"))
	m = updated.(Model)
	assert.Equal(t, "b", m.tree.SelectedID(), "j navigates the committed matches")

	updated, _ = m.Update(keypress("esc"))
	m = updated.(Model)
	assert.Equal(t, "", m.tree.Query(), "esc clears the committed filter")
	assert.ElementsMatch(t, []string{"a", "b", "c"}, rowIDs(m.tree),
		"esc restores the default list")
}

func TestViewShowsPersistentFilterIndicatorAfterCommit(t *testing.T) {
	m := newSizedModel(t, 220, 24, "proj")
	m.tree.SetForest([]*db.TreeNode{
		{Thing: db.Thing{ID: "a", Title: "alpha", Status: "active"}},
		{Thing: db.Thing{ID: "b", Title: "bravo", Status: "active"}},
	})
	m = findInModel(t, m, "alpha")
	updated, _ := m.Update(keypress("enter"))
	m = updated.(Model)

	out := stripANSI(m.View())
	header, _, _ := strings.Cut(out, "\n")
	assert.Contains(t, header, "find: ", "header shows the persistent filter indicator")
	assert.Contains(t, header, "alpha", "indicator shows the committed query")
}

func TestViewHeaderFilterStateReflectsShowAllToggle(t *testing.T) {
	m := newSizedModel(t, 120, 24, "proj")

	before := stripANSI(m.View())
	assert.Contains(t, before, "showing: active+planned")

	// Toggle the show-all filter via its real binding and re-render.
	updated, _ := m.Update(keypress("a"))
	m = updated.(Model)
	after := stripANSI(m.View())
	assert.Contains(t, after, "showing: all",
		"header filter state flips when show-all is toggled")
	assert.NotContains(t, after, "hidden: done/canceled")
}
