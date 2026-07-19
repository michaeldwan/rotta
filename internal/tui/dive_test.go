package tui

import (
	"context"
	"testing"

	tea "github.com/charmbracelet/bubbletea"
	"github.com/michaeldwan/things/internal/db"
	"github.com/michaeldwan/things/internal/view"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// diveModel returns a focused-detail model whose subject ("subj") carries
// structured edges and has one of them focused, ready for an Enter dive.
func diveModel(t *testing.T) Model {
	t.Helper()
	m := New(context.TODO(), nil, "proj")
	updated, _ := m.Update(tea.WindowSizeMsg{Width: 80, Height: 60})
	m = updated.(Model)
	m.tree.SetForest([]*view.ForestNode{{Thing: db.Thing{ID: "subj", Title: "Subject", Status: "observed"}}})
	m.selID = "subj"
	m.detailID = "subj"
	m.detail.SetData(detailData{thing: edgesThing("short body\n")})
	m.focus = focusDetail
	// Land focus on the first edge.
	m.detail = m.detail.MoveFocus(true)
	target, ok := m.detail.FocusedTarget()
	require.True(t, ok, "setup: an edge is focused")
	require.NotEmpty(t, target)
	return m
}

// Enter on a focused edge dives: the previous subject + scroll offset are pushed
// and the edge target becomes the subject.
func TestDivePushOnEnter(t *testing.T) {
	m := diveModel(t)
	target, _ := m.detail.FocusedTarget()

	updated, _ := m.Update(keypress("enter"))
	m = updated.(Model)

	require.Len(t, m.diveStack, 1, "dive pushed one frame")
	assert.Equal(t, "subj", m.diveStack[0].thingID, "previous subject pushed")
	assert.Equal(t, target, m.detailID, "edge target is now the subject")
	assert.Equal(t, "subj", m.tree.SelectedID(), "tree cursor did not move during the dive")
}

// A dived load (subject off the tree cursor) is NOT dropped as stale: the
// stale-guard keys on detailID, not selID.
func TestDiveLoadNotDroppedAsStale(t *testing.T) {
	m := diveModel(t)
	updated, _ := m.Update(keypress("enter"))
	m = updated.(Model)
	target := m.detailID
	require.NotEqual(t, m.selID, target, "subject is decoupled from the tree cursor")

	// The dived target's load lands. selID is still "subj"; the old guard would
	// drop this. The new guard (keyed on detailID) accepts it.
	updated, _ = m.Update(detailMsg{id: target, data: detailData{
		thing: db.Thing{ID: target, Title: "Dived Target", Status: "observed"}}})
	m = updated.(Model)
	assert.Contains(t, stripANSI(m.detail.View()), "Dived Target", "dived load updated the pane")

	// A load for the (now non-subject) tree selection is dropped as stale.
	updated, _ = m.Update(detailMsg{id: "subj", data: detailData{
		thing: db.Thing{ID: "subj", Title: "Stale Subject", Status: "observed"}}})
	m = updated.(Model)
	assert.NotContains(t, stripANSI(m.detail.View()), "Stale Subject", "stale selection load dropped")
}

// Esc pops one dive level, restoring the previous subject; an empty stack returns
// focus to the tree. The tree cursor never moved.
func TestDivePopOnEsc(t *testing.T) {
	m := diveModel(t)
	updated, _ := m.Update(keypress("enter"))
	m = updated.(Model)
	require.Len(t, m.diveStack, 1)

	updated, _ = m.Update(keypress("esc"))
	m = updated.(Model)
	assert.Empty(t, m.diveStack, "esc popped the dive frame")
	assert.Equal(t, "subj", m.detailID, "subject restored to the parent")
	assert.Equal(t, focusDetail, m.focus, "still on the detail until the stack empties")

	// Stack now empty: a further Esc returns focus to the tree.
	updated, _ = m.Update(keypress("esc"))
	m = updated.(Model)
	assert.Equal(t, focusTree, m.focus, "empty stack: esc returns to the tree")
	assert.Equal(t, "subj", m.tree.SelectedID(), "tree cursor unchanged throughout")
}

// Multi-level dive: diving from a dived subject pushes another frame; Esc pops
// one per press until the stack empties, then returns to the tree.
func TestDiveMultiLevel(t *testing.T) {
	m := diveModel(t)
	// Level 1.
	updated, _ := m.Update(keypress("enter"))
	m = updated.(Model)
	level1 := m.detailID
	require.Len(t, m.diveStack, 1)

	// The level-1 target loads with its own edges, focus one, dive again.
	updated, _ = m.Update(detailMsg{id: level1, data: detailData{thing: db.Thing{
		ID: level1, Title: "Level1", Status: "observed",
		Edges: &db.EdgesByDirection{Outgoing: map[string][]db.EdgeRef{
			"blocks": {{ID: "deep000001", Title: "Deep", Status: "observed"}}}}}}})
	m = updated.(Model)
	m.detail = m.detail.MoveFocus(true)
	require.True(t, func() bool { _, ok := m.detail.FocusedTarget(); return ok }(), "edge focused at level 1")

	updated, _ = m.Update(keypress("enter"))
	m = updated.(Model)
	require.Len(t, m.diveStack, 2, "second dive pushed another frame")
	assert.Equal(t, "deep000001", m.detailID)

	// Esc pops one level per press.
	updated, _ = m.Update(keypress("esc"))
	m = updated.(Model)
	require.Len(t, m.diveStack, 1, "first esc pops to level 1")
	assert.Equal(t, level1, m.detailID)

	updated, _ = m.Update(keypress("esc"))
	m = updated.(Model)
	require.Empty(t, m.diveStack, "second esc pops to the root subject")
	assert.Equal(t, "subj", m.detailID)
	assert.Equal(t, focusDetail, m.focus, "stack just emptied; focus still on detail")

	updated, _ = m.Update(keypress("esc"))
	m = updated.(Model)
	assert.Equal(t, focusTree, m.focus, "empty stack: esc returns to the tree")
}

// Esc-pop restores the previous subject's scroll offset when the reload lands —
// the restore is async, applied by SetDataAtOffset on the popped subject's
// detailMsg, not synchronously on the keypress.
func TestDivePopRestoresScrollOffset(t *testing.T) {
	m := diveModel(t)
	// Shrink the viewport so the edges sit below the fold; the unified down motion
	// then scrolls (building a non-zero offset) before landing focus on an edge.
	m.detail.SetSize(80, 6)
	parent := edgesThing("parent body line one\n\nparent body line two\n\nthree\n\nfour\n\nfive\n")
	m.detail.SetData(detailData{thing: parent})
	// Drive the motion down until an edge is focused; by then the viewport has
	// scrolled past the body, giving a positive offset to restore.
	for range 200 {
		m.detail = m.detail.MoveFocus(true)
		if _, ok := m.detail.FocusedTarget(); ok {
			break
		}
	}
	require.True(t, func() bool { _, ok := m.detail.FocusedTarget(); return ok }(), "edge focused")
	savedOffset := m.detail.Offset()
	require.Positive(t, savedOffset, "precondition: parent scrolled")

	updated, _ := m.Update(keypress("enter"))
	m = updated.(Model)
	require.Len(t, m.diveStack, 1)

	// Dived target loads at top.
	updated, _ = m.Update(detailMsg{id: m.detailID, data: detailData{
		thing: db.Thing{ID: m.detailID, Title: "Target", Status: "observed"}}})
	m = updated.(Model)
	require.Equal(t, 0, m.detail.Offset(), "dived target opens at the top")

	// Esc pops: the keypress alone does not restore scroll (no synchronous data).
	updated, cmd := m.Update(keypress("esc"))
	m = updated.(Model)
	require.NotNil(t, cmd, "pop schedules an async reload")

	// The async reload lands carrying the saved offset.
	off := savedOffset
	updated, _ = m.Update(detailMsg{id: "subj", data: detailData{thing: parent}, restoreOffset: &off})
	m = updated.(Model)
	assert.Equal(t, savedOffset, m.detail.Offset(), "popped subject's scroll offset restored on reload")
}

// The 500ms poll while dived reloads the dived subject (not the tree selection)
// and does not pop the stack or reset the dived scroll.
func TestPollDoesNotClobberDive(t *testing.T) {
	m := diveModel(t)
	updated, _ := m.Update(keypress("enter"))
	m = updated.(Model)
	target := m.detailID
	require.Len(t, m.diveStack, 1)
	// Shrink the viewport so the dived body overflows and can be scrolled.
	m.detail.SetSize(80, 6)

	// Land the dived target with a body that overflows the short viewport.
	long := "p1\n\np2\n\np3\n\np4\n\np5\n\np6\n\np7\n\np8\n"
	updated, _ = m.Update(detailMsg{id: target, data: detailData{
		thing: db.Thing{ID: target, Title: "Dived", Status: "observed", Body: long}}})
	m = updated.(Model)
	for range 8 {
		m.detail = m.detail.MoveFocus(true)
	}
	scrolled := m.detail.Offset()
	require.Positive(t, scrolled, "dived subject scrolled")

	// A poll picks up new data. SetForest puts the cursor back on "subj".
	updated, cmd := m.Update(dataMsg{
		forest:    []*view.ForestNode{{Thing: db.Thing{ID: "subj", Title: "Subject", Status: "observed"}}},
		watermark: 2,
	})
	m = updated.(Model)

	assert.Len(t, m.diveStack, 1, "poll did not pop the dive")
	assert.Equal(t, target, m.detailID, "poll kept the dived subject")
	assert.Equal(t, "subj", m.selID, "tree selection tracked separately")
	require.NotNil(t, cmd, "poll reloads the dived subject")

	// The reload of the dived subject must NOT reset scroll (same id → SetData
	// preserves offset).
	updated, _ = m.Update(detailMsg{id: target, data: detailData{
		thing: db.Thing{ID: target, Title: "Dived", Status: "observed", Body: long}}})
	m = updated.(Model)
	assert.Equal(t, scrolled, m.detail.Offset(), "poll refresh of the dived subject preserved scroll")
}

// A background refresh that removes the focused edge drops focus rather than
// re-pointing it (by index) at a different edge — so Enter can never dive into a
// thing the user did not select. Focus is preserved by target identity.
func TestDetailRefreshDropsFocusWhenEdgeRemoved(t *testing.T) {
	p := newDetailPanel(40, 60)
	p.SetData(detailData{thing: edgesThing("short body\n")})
	// Land focus on the last edge (the incoming child_of row, id "child00001").
	p = p.MoveFocus(true)
	p = p.MoveFocus(true)
	p = p.MoveFocus(true)
	require.Equal(t, 2, p.focusIdx)
	focusedID, ok := p.FocusedTarget()
	require.True(t, ok)
	require.Equal(t, "child00001", focusedID, "focused on the child edge")

	// A poll refresh (same subject id) returns a thing whose child edge is gone.
	shrunk := edgesThing("short body\n")
	delete(shrunk.Edges.Incoming, "child_of")
	p.SetData(detailData{thing: shrunk})

	_, ok = p.FocusedTarget()
	assert.False(t, ok, "focus drops when the focused edge is gone, not re-pointed by index")
}

// A refresh that adds an edge above the focused one keeps focus on the SAME edge
// (by identity), not the same index.
func TestDetailRefreshKeepsFocusByIdentity(t *testing.T) {
	p := newDetailPanel(40, 60)
	base := edgesThing("short body\n")
	p.SetData(detailData{thing: base})
	// Focus the last edge: id "child00001".
	p = p.MoveFocus(true)
	p = p.MoveFocus(true)
	p = p.MoveFocus(true)
	require.Equal(t, "child00001", mustTarget(t, p))

	// Add an incoming edge that sorts before "child00001" by id, shifting indices.
	grown := edgesThing("short body\n")
	grown.Edges.Incoming["child_of"] = append(
		[]db.EdgeRef{{ID: "aaaa000001", Title: "Earlier", Status: "observed"}},
		grown.Edges.Incoming["child_of"]...,
	)
	p.SetData(detailData{thing: grown})
	assert.Equal(t, "child00001", mustTarget(t, p),
		"focus stays on the same edge by identity despite the index shift")
}

func mustTarget(t *testing.T, p DetailPanel) string {
	t.Helper()
	id, ok := p.FocusedTarget()
	require.True(t, ok, "expected a focused edge")
	return id
}

// A dived subject that vanishes (its load returns not-found) abandons the dive
// back to the tree selection instead of painting a full-screen error.
func TestDiveVanishedSubjectFallsBackToTree(t *testing.T) {
	m := diveModel(t)
	updated, _ := m.Update(keypress("enter"))
	m = updated.(Model)
	require.Len(t, m.diveStack, 1)
	gone := m.detailID

	updated, _ = m.Update(detailGoneMsg{id: gone})
	m = updated.(Model)
	assert.Empty(t, m.diveStack, "vanished dived subject abandons the dive")
	assert.Equal(t, "subj", m.detailID, "pane re-roots on the tree selection")
	assert.Nil(t, m.err, "no full-screen error for a vanished subject")
}

// A stale detailGoneMsg (subject already moved on) is ignored.
func TestDetailGoneStaleIgnored(t *testing.T) {
	m := diveModel(t)
	updated, _ := m.Update(detailGoneMsg{id: "some-other-id"})
	m = updated.(Model)
	assert.Empty(t, m.diveStack, "no dive to abandon")
	assert.Nil(t, m.err)
	assert.Equal(t, "subj", m.detailID, "subject unchanged by a stale gone msg")
}
