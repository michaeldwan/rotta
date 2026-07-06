package tui

import (
	"context"
	"path/filepath"
	"strings"
	"testing"

	tea "github.com/charmbracelet/bubbletea"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/michaeldwan/things/internal/db"
	"github.com/michaeldwan/things/internal/view"
)

// newSizedModel returns a Model laid out at the given window size, with a small
// forest loaded so the panes have content.
func newSizedModel(t *testing.T, w, h int, scopeLabel string) Model {
	t.Helper()
	m := New(context.TODO(), nil, scopeLabel)
	updated, _ := m.Update(tea.WindowSizeMsg{Width: w, Height: h})
	m = updated.(Model)
	m.tree.SetForest([]*view.ForestNode{
		{Thing: db.Thing{ID: "a", Title: "Alpha", Status: "active"}},
		{Thing: db.Thing{ID: "b", Title: "Beta", Status: "done"}},
	})
	return m
}

// The redraw tick must re-arm itself, or relative timestamps would refresh once
// and then freeze. It carries no DB dependency, so it works on the nil-DB model.
func TestRedrawMsgRearmsItsTick(t *testing.T) {
	m := newSizedModel(t, 120, 24, "proj")
	_, cmd := m.Update(redrawMsg{})
	require.NotNil(t, cmd, "redraw must re-arm its own tick")
}

// The watermark gate is the point of the poll: when data_version hasn't advanced
// since the last load, refresh must short-circuit to nil — no conn, no
// view.Forest, no dataMsg. Seed the model's watermark to the live value and assert
// the poll is a no-op.
func TestRefreshSkipsLoadWhenWatermarkUnchanged(t *testing.T) {
	database, err := db.Open(filepath.Join(t.TempDir(), "t.db"))
	require.NoError(t, err, "Open")
	t.Cleanup(func() { database.Close() })
	ctx := context.Background()

	m := New(ctx, database, "")
	wm, err := database.DataVersion(ctx)
	require.NoError(t, err, "DataVersion")
	m.watermark = wm // as if we already loaded at the current version

	assert.Nil(t, m.refresh()(), "unchanged watermark must not reload")
}

// loadDetail composes the pane's data via view.Compose; this drives that command
// against a real DB and asserts the mapping into detailData — own comment surfaced
// as a comment, ancestor body and ancestor comment surfaced as inherited context
// with the body carrying no Kind and the note marked "comment". This is the one
// behavioral seam the view-layer migration changed (Kind now threads from the
// composed entry instead of being hard-coded per db query).
func TestLoadDetailMapsComposedView(t *testing.T) {
	database, err := db.Open(filepath.Join(t.TempDir(), "t.db"))
	require.NoError(t, err, "Open")
	t.Cleanup(func() { database.Close() })
	ctx := context.Background()
	conn, err := database.Conn(ctx)
	require.NoError(t, err, "Conn")

	plan, err := db.CreateThing(conn, db.CreateParams{Title: "plan", Body: db.NewProseLiteral("the plan body")})
	require.NoError(t, err, "create plan")
	leaf, err := db.CreateThing(conn, db.CreateParams{Title: "leaf"})
	require.NoError(t, err, "create leaf")
	_, _, err = db.CreateEdge(conn, leaf.ID, plan.ID, db.CreateEdgeParams{Type: db.EdgeTypeChildOf})
	require.NoError(t, err, "link child_of")
	_, err = db.CreateComment(conn, db.CreateCommentParams{Body: "leaf note"}, []string{leaf.ID})
	require.NoError(t, err, "leaf comment")
	_, err = db.CreateComment(conn, db.CreateCommentParams{Body: "plan decision"}, []string{plan.ID})
	require.NoError(t, err, "plan comment")
	database.Put(conn)

	m := New(ctx, database, "")
	msg := m.loadDetail(leaf.ID)()
	detail, ok := msg.(detailMsg)
	require.True(t, ok, "loadDetail returns a detailMsg, got %T", msg)
	require.Equal(t, leaf.ID, detail.id)

	require.Len(t, detail.data.comments, 1, "leaf's own comment")
	assert.Equal(t, "leaf note", detail.data.comments[0].Body)

	require.Len(t, detail.data.inherited, 2, "ancestor body then ancestor comment")
	assert.Equal(t, "the plan body", detail.data.inherited[0].Body)
	assert.Empty(t, detail.data.inherited[0].Kind, "an ancestor body carries no kind")
	assert.Equal(t, "plan decision", detail.data.inherited[1].Body)
	assert.Equal(t, "comment", detail.data.inherited[1].Kind, "an ancestor note is marked comment")
}

func TestViewRendersHeaderWithScopeAndHints(t *testing.T) {
	m := newSizedModel(t, 220, 24, "github.com/michaeldwan/things")
	out := stripANSI(m.View())
	require.NotEmpty(t, out)

	header, _, _ := strings.Cut(out, "\n")
	assert.Contains(t, header, "project: github.com/michaeldwan/things",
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
	m.tree.SetForest([]*view.ForestNode{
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
	m.tree.SetForest([]*view.ForestNode{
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
	m.tree.SetForest([]*view.ForestNode{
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

// helpVisible reports whether the rendered view shows the help overlay, keyed on
// its title and close hint.
func helpVisible(out string) bool {
	return strings.Contains(out, "? or esc to close")
}

func TestHelpOverlayOpensAndCloses(t *testing.T) {
	m := newSizedModel(t, 120, 24, "proj")
	require.False(t, m.showHelp, "setup: help closed on startup")
	require.NotContains(t, stripANSI(m.View()), "? or esc to close",
		"setup: overlay not rendered initially")

	updated, _ := m.Update(keypress("?"))
	m = updated.(Model)
	assert.True(t, m.showHelp, "? opens the help overlay")
	assert.True(t, helpVisible(stripANSI(m.View())), "overlay is rendered when open")

	updated, _ = m.Update(keypress("esc"))
	m = updated.(Model)
	assert.False(t, m.showHelp, "esc closes the help overlay")
	assert.False(t, helpVisible(stripANSI(m.View())), "overlay is gone after esc")

	// ? also closes it (toggle).
	updated, _ = m.Update(keypress("?"))
	m = updated.(Model)
	require.True(t, m.showHelp, "? reopens")
	updated, _ = m.Update(keypress("?"))
	m = updated.(Model)
	assert.False(t, m.showHelp, "? toggles the overlay closed")
}

func TestHelpOverlayScopedToFocus(t *testing.T) {
	// Tree-focus help lists Navigation + Filter; detail-focus help lists the
	// Detail pane group. The two renders must differ.
	tree := newSizedModel(t, 120, 30, "proj")
	updated, _ := tree.Update(keypress("?"))
	tree = updated.(Model)
	treeOut := stripANSI(tree.View())

	detail := newSizedModel(t, 120, 30, "proj")
	updated, _ = detail.Update(keypress("enter")) // focus the detail pane
	detail = updated.(Model)
	require.Equal(t, focusDetail, detail.focus, "setup: detail focused")
	updated, _ = detail.Update(keypress("?"))
	detail = updated.(Model)
	detailOut := stripANSI(detail.View())

	assert.Contains(t, treeOut, "Keys — tree", "tree overlay titled for the tree")
	assert.Contains(t, treeOut, "Navigation", "tree overlay lists Navigation")
	assert.Contains(t, treeOut, "Filter", "tree overlay lists Filter")
	assert.NotContains(t, treeOut, "Detail pane", "tree overlay omits the detail group")

	assert.Contains(t, detailOut, "Keys — detail", "detail overlay titled for the detail")
	assert.Contains(t, detailOut, "Detail pane", "detail overlay lists the Detail pane group")
	assert.NotContains(t, detailOut, "Navigation", "detail overlay omits Navigation")

	assert.NotEqual(t, treeOut, detailOut, "tree and detail help render differently")
}

func TestHelpInertWhileFinding(t *testing.T) {
	m := newSizedModel(t, 120, 24, "proj")
	updated, _ := m.Update(keypress("/"))
	m = updated.(Model)
	require.True(t, m.tree.Finding(), "setup: find overlay open")

	updated, _ = m.Update(keypress("?"))
	m = updated.(Model)
	assert.False(t, m.showHelp, "? does not open help while finding")
	assert.False(t, helpVisible(stripANSI(m.View())), "no overlay rendered while finding")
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
