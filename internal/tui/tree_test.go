package tui

import (
	"strings"
	"testing"

	tea "github.com/charmbracelet/bubbletea"
	"github.com/charmbracelet/lipgloss"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/michaeldwan/things/internal/db"
	"github.com/michaeldwan/things/internal/view"
)

func mkNode(id, title string, children ...*view.ForestNode) *view.ForestNode {
	return &view.ForestNode{
		Thing:    db.Thing{ID: id, Title: title, Status: "open"},
		Children: children,
	}
}

func newTree(t *testing.T, forest []*view.ForestNode) TreePanel {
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
	case "enter":
		return tea.KeyMsg{Type: tea.KeyEnter}
	case "tab":
		return tea.KeyMsg{Type: tea.KeyTab}
	case "esc":
		return tea.KeyMsg{Type: tea.KeyEsc}
	}
	return tea.KeyMsg{Type: tea.KeyRunes, Runes: []rune(s)}
}

func TestTreeFlattenSimple(t *testing.T) {
	forest := []*view.ForestNode{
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
	forest := []*view.ForestNode{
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
	forest := []*view.ForestNode{
		mkNode("a", "A",
			mkNode("a1", "A1"),
		),
	}
	p := newTree(t, forest)
	require.Len(t, p.rows, 2, "initial rows (expanded by default)")
	// Collapse "a".
	p, _ = p.Update(keypress("h"))
	assert.Len(t, p.rows, 1, "after h on parent")
	// Expand again with l.
	p, _ = p.Update(keypress("l"))
	assert.Len(t, p.rows, 2, "after l")
}

func TestTreeHAscendsToParent(t *testing.T) {
	forest := []*view.ForestNode{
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
	forest := []*view.ForestNode{
		mkNode("a", "A"), mkNode("b", "B"),
	}
	p := newTree(t, forest)
	p, _ = p.Update(keypress("j"))
	require.Equal(t, "b", p.SelectedID(), "setup")
	// Simulate data refresh: same forest replayed.
	p.SetForest(forest)
	assert.Equal(t, "b", p.SelectedID(), "selection lost across refresh")
	// Now refresh with b removed; selection should fall back to a.
	p.SetForest([]*view.ForestNode{mkNode("a", "A")})
	assert.Equal(t, "a", p.SelectedID(), "after deletion of selected")
}

// stripANSI removes ANSI escape sequences so tests can assert on visible text.
func stripANSI(s string) string {
	var b strings.Builder
	for i := 0; i < len(s); i++ {
		if s[i] == 0x1b {
			for i < len(s) && s[i] != 'm' {
				i++
			}
			continue
		}
		b.WriteByte(s[i])
	}
	return b.String()
}

func TestTreeRowRendersFrontierWord(t *testing.T) {
	node := mkNode("a", "Title A")
	node.Thing.Status = "open"
	node.Thing.Frontier = "ready"
	p := newTree(t, []*view.ForestNode{node})
	row := stripANSI(p.renderRow(p.rows[0]))
	assert.Contains(t, row, "ready", "frontier word")
	assert.NotContains(t, row, "open", "raw status must not appear")
}

func TestTreeRowRendersSignals(t *testing.T) {
	node := mkNode("a", "Title A")
	node.Thing.Frontier = "ready"
	node.Thing.Claimed = true
	node.Thing.Stale = true
	p := newTree(t, []*view.ForestNode{node})
	row := stripANSI(p.renderRow(p.rows[0]))
	assert.Contains(t, row, "[claimed]", "claimed marker missing; row=%q", row)
	assert.Contains(t, row, "[stale]", "stale marker missing; row=%q", row)
	assert.NotContains(t, row, "[STALE]", "thing-level marker must differ from goal staleness; row=%q", row)
}

func TestTreeRowDropsID(t *testing.T) {
	node := mkNode("01krpyt5krzd7fmzg0fmgpqt6p", "Title A")
	node.Thing.Frontier = "ready"
	p := newTree(t, []*view.ForestNode{node})
	row := stripANSI(p.renderRow(p.rows[0]))
	assert.NotContains(t, row, "01krpyt5kr", "ID prefix must not appear in the row")
}

func TestTreeRowTagsDimWhenUnset(t *testing.T) {
	node := mkNode("a", "Title A")
	node.Thing.Frontier = "ready"
	p := newTree(t, []*view.ForestNode{node})
	row := stripANSI(p.renderRow(p.rows[0]))
	// Only the tags column renders the unset em dash; priority is the column
	// (default 0), so it always renders the neutral · arrow rather than a placeholder.
	assert.Equal(t, 1, strings.Count(row, "—"), "unset tags renders as —; row=%q", row)
	assert.Contains(t, row, "·", "default priority renders as ·; row=%q", row)
}

func TestTreeRowPriorityRendersAsArrow(t *testing.T) {
	cases := map[int]string{
		1:  "↑",
		0:  "·",
		-1: "↓",
	}
	for value, glyph := range cases {
		node := mkNode("a", "Title A")
		node.Thing.Frontier = "ready"
		node.Thing.Priority = value
		p := newTree(t, []*view.ForestNode{node})
		row := stripANSI(p.renderRow(p.rows[0]))
		assert.Contains(t, row, glyph, "priority %d renders as %s; row=%q", value, glyph, row)
	}
}

func TestTreeRowsAreColumnAligned(t *testing.T) {
	short := mkNode("a", "A")
	short.Thing.Frontier = "ready"
	long := mkNode("b", strings.Repeat("X", 40))
	long.Thing.Frontier = "blocked"
	p := newTree(t, []*view.ForestNode{short, long})
	// The PRIORITY/TAGS right rail must start at the same column on every row,
	// regardless of title width. Locate the em-dash right-rail column.
	col := func(r treeRow) int {
		return strings.Index(stripANSI(p.renderRow(r)), "—")
	}
	assert.Equal(t, col(p.rows[0]), col(p.rows[1]), "right-rail columns not aligned across rows")
}

func TestTreeRowStaysSingleLine(t *testing.T) {
	// A title and a tags value both longer than their columns must truncate,
	// never wrap: the viewport assumes exactly one physical line per node.
	node := mkNode("a", strings.Repeat("X", 200))
	node.Thing.Frontier = "ready"
	node.Thing.Tags = []string{"infrastructure-platform", "observability", "reliability"}
	p := NewTreePanel(DefaultStyles(), DefaultKeyMap())
	p.SetSize(60, 100)
	p.SetForest([]*view.ForestNode{node})
	row := p.renderRow(p.rows[0])
	assert.NotContains(t, row, "\n", "row must be a single physical line; got %q", row)
}

func TestTreeRowRendersTags(t *testing.T) {
	// The tags right-rail column joins Thing.Tags with ", "; a wide enough panel
	// shows the joined value before truncation.
	node := mkNode("a", "Title")
	node.Thing.Frontier = "ready"
	node.Thing.Tags = []string{"api", "web"}
	p := NewTreePanel(DefaultStyles(), DefaultKeyMap())
	p.SetSize(120, 100)
	p.SetForest([]*view.ForestNode{node})
	assert.Contains(t, stripANSI(p.renderRow(p.rows[0])), "api, web", "tags render comma-joined in the right rail")
}

func TestTreeRowClipsToPanelWidth(t *testing.T) {
	// On a panel narrower than the fixed columns, the row must still clip to
	// p.width so app.go's Width(leftW) wrap doesn't push it onto a second line.
	node := mkNode("a", "Title")
	node.Thing.Frontier = "blocked"
	p := NewTreePanel(DefaultStyles(), DefaultKeyMap())
	p.SetSize(20, 100) // 20 < statusColWidth+priorityColWidth+tagsColWidth+gaps
	p.SetForest([]*view.ForestNode{node})
	row := p.renderRow(p.rows[0])
	assert.LessOrEqual(t, lipgloss.Width(row), 20, "row display width must not exceed panel width")
}

func TestTreePlanRowShowsProgressRollup(t *testing.T) {
	// Parent with three child_of descendants, two done.
	c1 := mkNode("c1", "C1")
	c1.Thing.Status = "done"
	c2 := mkNode("c2", "C2")
	c2.Thing.Status = "done"
	c3 := mkNode("c3", "C3")
	c3.Thing.Status = "open"
	parent := mkNode("p", "Plan", c1, c2, c3)
	p := newTree(t, []*view.ForestNode{parent})
	require.Equal(t, "p", p.rows[0].thing.ID, "first row is the plan")
	row := stripANSI(p.renderRow(p.rows[0]))
	assert.Contains(t, row, "2/3 done", "plan progress rollup; row=%q", row)
	// A leaf row carries no rollup (the "N/M done" string never appears).
	leaf := stripANSI(p.renderRow(p.rows[1]))
	assert.NotContains(t, leaf, "/", "leaf row must not show a rollup; row=%q", leaf)
}

func TestTreeRollupCountsNestedDescendants(t *testing.T) {
	// Grandchild done counts toward the root plan's rollup.
	gc := mkNode("gc", "GC")
	gc.Thing.Status = "done"
	mid := mkNode("mid", "Mid", gc)
	root := mkNode("root", "Root", mid)
	p := newTree(t, []*view.ForestNode{root})
	assert.Equal(t, 1, p.rows[0].doneDesc, "done descendants (nested)")
	assert.Equal(t, 2, p.rows[0].totalDesc, "total descendants (mid + gc)")
}

func TestTreeRollupCountsHiddenDescendantsWhenCollapsed(t *testing.T) {
	// Collapsing the plan hides its descendants from the rows, but the rollup
	// must still count them (exercises the subtreeProgress branch).
	gc := mkNode("gc", "GC")
	gc.Thing.Status = "done"
	mid := mkNode("mid", "Mid", gc)
	root := mkNode("root", "Root", mid)
	// gc is done, which the default filter would hide; this test is about the
	// rollup count while collapsed, so show everything to isolate that.
	p := NewTreePanel(DefaultStyles(), DefaultKeyMap())
	p.SetSize(80, 100)
	p.showAll = true
	p.SetForest([]*view.ForestNode{root})
	require.Len(t, p.rows, 3, "expanded: root + mid + gc visible")

	p, _ = p.Update(keypress("h")) // collapse the root plan
	require.Len(t, p.rows, 1, "collapsed: only the root row is visible")
	assert.Equal(t, 1, p.rows[0].doneDesc, "done descendants still counted while collapsed")
	assert.Equal(t, 2, p.rows[0].totalDesc, "total descendants still counted while collapsed")
	row := stripANSI(p.renderRow(p.rows[0]))
	assert.Contains(t, row, "1/2 done", "collapsed plan still shows its rollup; row=%q", row)
}

// withStatus sets a node's raw status and returns it, for terser test setup.
func withStatus(n *view.ForestNode, status db.Status) *view.ForestNode {
	n.Thing.Status = status
	return n
}

func rowIDs(p TreePanel) []string {
	ids := make([]string, len(p.rows))
	for i, r := range p.rows {
		ids[i] = r.thing.ID
	}
	return ids
}

func TestTreePassesThroughCanonicalForestOrder(t *testing.T) {
	// Sibling ordering is view.Forest's job. Deliberately mix the fields used by
	// its sort and pass an order those fields wouldn't produce on their own: the
	// TUI must preserve the received order, then flatten each subtree depth-first.
	terminalNote := withStatus(mkNode("note", "Terminal note"), db.StatusDone)
	terminalNote.Thing.Type = db.TypeNote
	terminalNote.Thing.Priority = -1

	highTask := withStatus(mkNode("task", "High task"), db.StatusOpen)
	highTask.Thing.Type = db.TypeTask
	highTask.Thing.Priority = 1

	child := withStatus(mkNode("child", "Child"), db.StatusOpen)
	lowPlan := withStatus(mkNode("plan", "Low plan", child), db.StatusOpen)
	lowPlan.Thing.Type = db.TypePlan
	lowPlan.Thing.Priority = -1

	p := NewTreePanel(DefaultStyles(), DefaultKeyMap())
	p.SetSize(80, 100)
	p.showAll = true
	p.SetForest([]*view.ForestNode{terminalNote, highTask, lowPlan})
	assert.Equal(t, []string{"note", "task", "plan", "child"}, rowIDs(p),
		"TUI renders the received order, parent then subtree, without re-sorting")
}

func TestTreeDefaultHidesTerminalFrontier(t *testing.T) {
	// A row whose raw status is live but whose frontier is terminal is
	// hidden by default — exercises hiddenStatus's frontier branch.
	doneEff := withStatus(mkNode("de", "DoneEff"), "open")
	doneEff.Thing.Frontier = "done"
	forest := []*view.ForestNode{
		withStatus(mkNode("act", "Act"), "open"),
		doneEff,
	}
	p := newTree(t, forest)
	assert.Equal(t, []string{"act"}, rowIDs(p), "terminal frontier hidden by default")
}

func TestTreeDefaultHidesDoneAndCanceled(t *testing.T) {
	forest := []*view.ForestNode{
		withStatus(mkNode("act", "Act"), "open"),
		withStatus(mkNode("dn", "Done"), "done"),
		withStatus(mkNode("cn", "Canceled"), "canceled"),
	}
	p := newTree(t, forest)
	assert.Equal(t, []string{"act"}, rowIDs(p), "done and canceled hidden by default")
}

func TestTreeToggleShowsDoneAndCanceled(t *testing.T) {
	forest := []*view.ForestNode{
		withStatus(mkNode("act", "Act"), "open"),
		withStatus(mkNode("dn", "Done"), "done"),
	}
	p := newTree(t, forest)
	require.Equal(t, []string{"act"}, rowIDs(p), "setup: done hidden")
	p, _ = p.Update(keypress("a")) // toggle on
	assert.ElementsMatch(t, []string{"act", "dn"}, rowIDs(p), "toggle reveals done")
	p, _ = p.Update(keypress("a")) // toggle back off
	assert.Equal(t, []string{"act"}, rowIDs(p), "toggle hides done again")
}

func TestTreeTerminalRootHiddenUntilToggle(t *testing.T) {
	// A done root (even with a live child) is a terminal node, so it and its
	// whole subtree are hidden by default. ToggleAll reveals them.
	child := withStatus(mkNode("kid", "Kid"), "open")
	plan := withStatus(mkNode("plan", "Plan"), "done")
	plan.Children = []*view.ForestNode{child}
	forest := []*view.ForestNode{plan}
	p := newTree(t, forest)
	assert.Empty(t, rowIDs(p), "terminal root and its subtree hidden by default")
	p, _ = p.Update(keypress("a")) // ToggleAll reveals terminal roots
	assert.Equal(t, []string{"plan", "kid"}, rowIDs(p), "show-all reveals the terminal root and subtree")
}

func TestTreeNonTerminalRootHidesDoneLeaf(t *testing.T) {
	// The done/canceled filter is per-node: a done leaf under a live root is
	// hidden by default while its live sibling stays. ToggleAll reveals it.
	doneKid := withStatus(mkNode("dk", "DoneKid"), "done")
	liveKid := withStatus(mkNode("ak", "LiveKid"), "open")
	plan := withStatus(mkNode("plan", "Plan"), "open")
	plan.Children = []*view.ForestNode{doneKid, liveKid}
	forest := []*view.ForestNode{plan}
	p := newTree(t, forest)
	assert.ElementsMatch(t, []string{"plan", "ak"}, rowIDs(p),
		"done leaf hidden under a live root; live sibling stays")
	p, _ = p.Update(keypress("a")) // ToggleAll reveals the done leaf
	assert.ElementsMatch(t, []string{"plan", "dk", "ak"}, rowIDs(p),
		"show-all reveals the done leaf")
}

func TestTreeToggleSnapsCursorOffHiddenRow(t *testing.T) {
	// Reveal done, move the cursor onto the done row, toggle back off: the
	// cursor must snap to a still-visible row.
	forest := []*view.ForestNode{
		withStatus(mkNode("act", "Act"), "open"),
		withStatus(mkNode("dn", "Done"), "done"),
	}
	p := newTree(t, forest)
	p, _ = p.Update(keypress("a")) // show all
	// Move cursor to the done row (it sorts after the live row).
	for p.SelectedID() != "dn" {
		p, _ = p.Update(keypress("j"))
	}
	require.Equal(t, "dn", p.SelectedID(), "setup: cursor on done row")
	p, _ = p.Update(keypress("a")) // hide done again
	assert.Equal(t, "act", p.SelectedID(), "cursor snapped to a visible row")
}

func TestFuzzyMatch(t *testing.T) {
	// Subsequence, case-insensitive; empty query matches everything.
	assert.True(t, fuzzyMatch("", "anything"), "empty query matches")
	assert.True(t, fuzzyMatch("ftf", "fuzzy title find"), "subsequence across words")
	assert.True(t, fuzzyMatch("TITLE", "fuzzy title find"), "case-insensitive")
	assert.True(t, fuzzyMatch("find", "fuzzy title find"), "contiguous tail")
	assert.False(t, fuzzyMatch("xyz", "fuzzy title find"), "non-subsequence rejected")
	assert.False(t, fuzzyMatch("dnif", "fuzzy title find"), "out-of-order rejected")
}

// typeFind opens the find overlay (via "/") then sends each rune of query.
func typeFind(p TreePanel, query string) TreePanel {
	p, _ = p.Update(keypress("/"))
	for _, r := range query {
		p, _ = p.Update(keypress(string(r)))
	}
	return p
}

func TestTreeFindFiltersByTitle(t *testing.T) {
	forest := []*view.ForestNode{
		mkNode("a", "alpha"),
		mkNode("b", "bravo"),
		mkNode("c", "charlie"),
	}
	p := newTree(t, forest)
	p = typeFind(p, "brv")
	assert.Equal(t, []string{"b"}, rowIDs(p), "only the fuzzy-matching title remains")
}

func TestTreeFindKeepsAncestorsOfMatch(t *testing.T) {
	// A deep leaf matches; its parent and grandparent stay visible as ancestors
	// even though their own titles don't match the query.
	leaf := mkNode("leaf", "needle")
	mid := mkNode("mid", "Mid", leaf)
	root := mkNode("root", "Root", mid)
	p := newTree(t, []*view.ForestNode{root})
	p = typeFind(p, "needle")
	assert.Equal(t, []string{"root", "mid", "leaf"}, rowIDs(p),
		"ancestor chain of a match stays visible")
}

func TestTreeFindKeepsDiamondOccurrencesIndependent(t *testing.T) {
	// The forest is a DAG flattened to a tree: one thing can appear under two
	// parents as separate nodes sharing a Thing.ID. A match under one occurrence
	// must not make the other occurrence visible. (Regression guard: a visibility
	// map keyed on Thing.ID instead of *ForestNode would let one position's match
	// bleed into the other.)
	sharedA := mkNode("shared", "Shared", mkNode("x", "needle"))
	sharedB := mkNode("shared", "Shared", mkNode("y", "haystack"))
	rootA := mkNode("a", "Root A", sharedA)
	rootB := mkNode("b", "Root B", sharedB)
	p := newTree(t, []*view.ForestNode{rootA, rootB})
	p = typeFind(p, "needle")
	assert.Equal(t, []string{"a", "shared", "x"}, rowIDs(p),
		"only the occurrence whose descendant matches stays visible")
}

func TestTreeFindEscClears(t *testing.T) {
	forest := []*view.ForestNode{
		mkNode("a", "alpha"),
		mkNode("b", "bravo"),
	}
	p := newTree(t, forest)
	p = typeFind(p, "alpha")
	require.Equal(t, []string{"a"}, rowIDs(p), "setup: filtered to alpha")
	require.True(t, p.Finding(), "setup: overlay open")
	p, _ = p.Update(tea.KeyMsg{Type: tea.KeyEsc})
	assert.False(t, p.Finding(), "esc closes the overlay")
	assert.ElementsMatch(t, []string{"a", "b"}, rowIDs(p), "esc clears the filter")
}

func TestTreeFindCommitKeepsFilterAndExitsFinding(t *testing.T) {
	// Enter commits: the input blurs (Finding false) but the filtered tree and the
	// committed query persist, so the result stays narrowed.
	forest := []*view.ForestNode{
		mkNode("a", "alpha"),
		mkNode("b", "bravo"),
		mkNode("c", "charlie"),
	}
	p := newTree(t, forest)
	p = typeFind(p, "brv")
	require.True(t, p.Finding(), "setup: input focused while typing")
	p, _ = p.Update(keypress("enter"))
	assert.False(t, p.Finding(), "enter blurs the input")
	assert.Equal(t, "brv", p.Query(), "committed query persists")
	assert.Equal(t, []string{"b"}, rowIDs(p), "filtered tree persists after commit")
}

func TestTreeNavigatesAfterCommit(t *testing.T) {
	// After commit, arrows/j/k drive the tree cursor over the matches rather than
	// editing the (now blurred) query.
	forest := []*view.ForestNode{
		mkNode("a", "alpha one"),
		mkNode("b", "alpha two"),
		mkNode("c", "bravo"),
	}
	p := newTree(t, forest)
	p = typeFind(p, "alpha")
	p, _ = p.Update(keypress("enter"))
	require.Equal(t, []string{"a", "b"}, rowIDs(p), "setup: two matches committed")
	require.Equal(t, "a", p.SelectedID(), "cursor on first match")
	p, _ = p.Update(keypress("j"))
	assert.Equal(t, "b", p.SelectedID(), "j navigates the committed matches")
}

func TestTreeCommitEmptyQueryLeavesUnfiltered(t *testing.T) {
	// Committing an empty query matches everything: no indicator, full tree.
	forest := []*view.ForestNode{
		mkNode("a", "alpha"),
		mkNode("b", "bravo"),
	}
	p := newTree(t, forest)
	p, _ = p.Update(keypress("/")) // open, type nothing
	p, _ = p.Update(keypress("enter"))
	assert.False(t, p.Finding(), "input blurred")
	assert.Equal(t, "", p.Query(), "no committed query")
	assert.ElementsMatch(t, []string{"a", "b"}, rowIDs(p), "tree unfiltered")
}

func TestTreeClearQueryRestoresDefaultList(t *testing.T) {
	// ClearQuery drops a committed filter and restores the unfiltered list.
	forest := []*view.ForestNode{
		mkNode("a", "alpha"),
		mkNode("b", "bravo"),
	}
	p := newTree(t, forest)
	p = typeFind(p, "alpha")
	p, _ = p.Update(keypress("enter"))
	require.Equal(t, "alpha", p.Query(), "setup: committed filter")
	p.ClearQuery()
	assert.Equal(t, "", p.Query(), "query cleared")
	assert.ElementsMatch(t, []string{"a", "b"}, rowIDs(p), "default list restored")
}

func TestTreeCommitPreservesShape(t *testing.T) {
	// Committing a deep-leaf match keeps the ancestor chain (tree shape), never a
	// flat match list.
	leaf := mkNode("leaf", "needle")
	mid := mkNode("mid", "Mid", leaf)
	root := mkNode("root", "Root", mid)
	p := newTree(t, []*view.ForestNode{root})
	p = typeFind(p, "needle")
	p, _ = p.Update(keypress("enter"))
	assert.Equal(t, []string{"root", "mid", "leaf"}, rowIDs(p),
		"committed filter keeps the match's ancestor chain")
}

func TestTreeViewNeverShowsFilterInput(t *testing.T) {
	// The filter input lives in the header; the tree pane must not render it, so
	// result rows are never shifted or obscured.
	forest := []*view.ForestNode{mkNode("a", "alpha"), mkNode("b", "bravo")}
	p := newTree(t, forest)
	p, _ = p.Update(keypress("/")) // input focused
	view := stripANSI(p.View())
	assert.NotContains(t, view, "fuzzy title", "tree pane does not render the input placeholder")
	assert.NotContains(t, view, "/", "tree pane does not render the input prompt")
}

func TestTreeZeroMatchRendersCalmly(t *testing.T) {
	// A query matching nothing leaves zero rows; View must render the empty-state
	// placeholder, not crash. (Full empty-state polish is a separate ticket.)
	forest := []*view.ForestNode{mkNode("a", "alpha"), mkNode("b", "bravo")}
	p := newTree(t, forest)
	p = typeFind(p, "zzz")
	require.Empty(t, rowIDs(p), "no rows match the query")
	assert.NotPanics(t, func() { _ = p.View() }, "zero-match view must not crash")
	assert.Contains(t, stripANSI(p.View()), "(no things)", "empty state placeholder renders")
}

func TestTreeFindBypassesStatusFilter(t *testing.T) {
	// "alpha" matches both a live and a done root. An active find query searches
	// everything and bypasses the done/canceled filter, so the done match
	// surfaces even with show-all off; the non-matching "bravo" is excluded.
	forest := []*view.ForestNode{
		withStatus(mkNode("live", "alpha live"), "open"),
		withStatus(mkNode("dead", "alpha done"), "done"),
		withStatus(mkNode("other", "bravo"), "open"),
	}
	p := newTree(t, forest)
	require.False(t, p.ShowAll(), "setup: show-all off")
	p = typeFind(p, "alpha")
	assert.ElementsMatch(t, []string{"live", "dead"}, rowIDs(p),
		"find surfaces the done match regardless of status, excludes bravo")
}

func TestTreeFindSurfacesMatchInsideClosedRoot(t *testing.T) {
	// Branch 3: a match buried inside a closed (done) root surfaces under an
	// active query with its full ancestor chain, even with show-all off.
	leaf := mkNode("leaf", "needle")
	mid := withStatus(mkNode("mid", "Mid"), "open")
	mid.Children = []*view.ForestNode{leaf}
	root := withStatus(mkNode("root", "Root"), "done")
	root.Children = []*view.ForestNode{mid}
	p := newTree(t, []*view.ForestNode{root})
	require.Empty(t, rowIDs(p), "setup: closed root hidden with no query")
	p = typeFind(p, "needle")
	assert.Equal(t, []string{"root", "mid", "leaf"}, rowIDs(p),
		"match inside a closed root surfaces with its ancestor chain")
}

func TestTreeStatusFilterAppliedToDescendants(t *testing.T) {
	// Branch 4: the done/canceled filter is per-node. A done child under a live
	// root is hidden along with its whole subtree (the canceled grandchild too),
	// so only the live root remains in the default empty-query view.
	gc := withStatus(mkNode("gc", "GC"), "canceled")
	doneChild := withStatus(mkNode("dc", "DoneChild"), "done")
	doneChild.Children = []*view.ForestNode{gc}
	root := withStatus(mkNode("root", "Root"), "open")
	root.Children = []*view.ForestNode{doneChild}
	p := newTree(t, []*view.ForestNode{root})
	assert.Equal(t, []string{"root"}, rowIDs(p),
		"done child and its subtree hidden under a live root")
	p, _ = p.Update(keypress("a")) // ToggleAll reveals the terminal subtree
	assert.ElementsMatch(t, []string{"root", "dc", "gc"}, rowIDs(p),
		"show-all reveals the done/canceled descendants")
}

func TestTreeFindConsumesNavKeysAsQuery(t *testing.T) {
	// While the overlay is open, j/k/h/a feed the query rather than driving the
	// tree. A title made of those letters must still be reachable.
	forest := []*view.ForestNode{
		mkNode("a", "jkha"),
		mkNode("b", "other"),
	}
	p := newTree(t, forest)
	p = typeFind(p, "jkha")
	assert.Equal(t, "jkha", p.find.Value(), "nav keys typed into the query")
	assert.Equal(t, []string{"a"}, rowIDs(p), "query filters to the matching title")
}

func TestTreeEmitsSelectionChanged(t *testing.T) {
	forest := []*view.ForestNode{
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

func TestVisibleWindow(t *testing.T) {
	cases := []struct {
		name   string
		cursor int
		total  int
		height int
		first  int
		last   int
	}{
		{"empty", 0, 0, 5, 0, 0},
		{"height zero", 3, 10, 0, 0, 0},
		{"fits entirely", 1, 3, 5, 0, 3},
		{"cursor at top", 0, 10, 5, 0, 5},
		{"cursor near bottom", 8, 10, 5, 5, 10},
		{"cursor at end", 9, 10, 5, 5, 10},
		{"cursor middle", 5, 20, 6, 2, 8},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			first, last := visibleWindow(tc.cursor, tc.total, tc.height)
			assert.Equal(t, tc.first, first)
			assert.Equal(t, tc.last, last)
		})
	}
}

func TestPadToHeight(t *testing.T) {
	p := NewTreePanel(DefaultStyles(), DefaultKeyMap())
	p.height = 0
	assert.Equal(t, "content", p.padToHeight("content"), "height<1 returns content unchanged")

	p.height = 5
	assert.Equal(t, "a\nb\n\n\n", p.padToHeight("a\nb"))
	assert.Equal(t, "content\n\n\n\n", p.padToHeight("content"))
}

// renderRow must keep a row on a single physical line even when the title or a
// facet carries a newline/tab/CR — renderRow runs raw values through
// sanitizeInline before styling, holding the viewport's one-line-per-row
// invariant. (The escape-stripping itself is covered in sanitize_test.go.)
func TestTreeRowKeepsTitleOnOneLine(t *testing.T) {
	node := mkNode("a", "ops\nINJECTED\ttail")
	node.Thing.Frontier = "ready"
	p := newTree(t, []*view.ForestNode{node})
	row := p.renderRow(p.rows[0])
	assert.Equal(t, 1, strings.Count(row, "\n")+1, "a multi-line title must still render on one row")
}

// touchedAt sets a node's updated_at from epoch ms and returns it, for terser
// freshness test setup.
func touchedAt(n *view.ForestNode, ms int64) *view.ForestNode {
	n.Thing.UpdatedAt = db.FormatMS(ms)
	return n
}

func TestTreeSubtreeLastTouchedPicksMaxDescendant(t *testing.T) {
	// A row's lastTouchedMS is the MAX updated_at over itself and all child_of
	// descendants — here the grandchild is the most recently touched, so the
	// root carries its timestamp even though the root and mid are older.
	const day = int64(24 * 60 * 60 * 1000)
	gc := touchedAt(mkNode("gc", "GC"), 3*day)
	mid := touchedAt(mkNode("mid", "Mid", gc), 2*day)
	root := touchedAt(mkNode("root", "Root", mid), 1*day)
	p := newTree(t, []*view.ForestNode{root})
	require.Equal(t, "root", p.rows[0].thing.ID, "first row is the root")
	assert.Equal(t, 3*day, p.rows[0].lastTouchedMS, "root folds in the freshest descendant")
}

func TestTreeSubtreeLastTouchedAgreesWhenCollapsed(t *testing.T) {
	// Collapsing hides descendants from the rows, but the subtreeProgress path
	// must fold the same MAX updated_at as the expanded appendNode path.
	const day = int64(24 * 60 * 60 * 1000)
	gc := touchedAt(mkNode("gc", "GC"), 3*day)
	mid := touchedAt(mkNode("mid", "Mid", gc), 2*day)
	root := touchedAt(mkNode("root", "Root", mid), 1*day)
	p := newTree(t, []*view.ForestNode{root})
	p, _ = p.Update(keypress("h")) // collapse the root
	require.Len(t, p.rows, 1, "collapsed: only the root row is visible")
	assert.Equal(t, 3*day, p.rows[0].lastTouchedMS, "collapsed root still folds the freshest descendant")
}

func TestTreeFreshnessRankMapsVisibleSpan(t *testing.T) {
	// Across the visible set, the oldest row maps to level 0 (thinnest glyph) and
	// the newest to level 7 (█); with only two distinct values, rank and lerp
	// agree at the endpoints.
	const day = int64(24 * 60 * 60 * 1000)
	oldest := touchedAt(mkNode("a", "A"), 1*day)
	newest := touchedAt(mkNode("b", "B"), 10*day)
	p := newTree(t, []*view.ForestNode{oldest, newest})

	oldestRow := p.rows[rowIndex(p, "a")]
	newestRow := p.rows[rowIndex(p, "b")]
	assert.Equal(t, 0, p.freshnessLevel(oldestRow.lastTouchedMS), "oldest visible row is level 0")
	assert.Equal(t, len(freshnessGlyphs)-1, p.freshnessLevel(newestRow.lastTouchedMS), "newest visible row is the top level")
	assert.Contains(t, stripANSI(p.renderRow(oldestRow)), freshnessGlyphs[0], "oldest renders the thinnest glyph")
	assert.Contains(t, stripANSI(p.renderRow(newestRow)), "█", "newest renders the full glyph")
}

func TestTreeFreshnessZeroSpanRendersNewest(t *testing.T) {
	// A single-row set has one distinct value; every row renders at the newest
	// level (█) rather than being drawn as the stalest.
	const day = int64(24 * 60 * 60 * 1000)
	p := newTree(t, []*view.ForestNode{touchedAt(mkNode("a", "A"), 5*day)})
	require.Len(t, p.rows, 1)
	assert.Equal(t, len(freshnessGlyphs)-1, p.freshnessLevel(p.rows[0].lastTouchedMS), "single distinct value clamps to the newest level")
	assert.Contains(t, stripANSI(p.renderRow(p.rows[0])), "█", "single row renders the full glyph")
}

func TestTreeFreshnessLevelClampsOutOfRankedSet(t *testing.T) {
	// freshnessLevel is the sole index origin for both the glyph and brightness
	// arrays, so it must clamp inputs outside the tracked set of distinct visible
	// values — a timestamp older than every tracked value, or newer than every
	// tracked value, ranks at the nearest end rather than an out-of-bounds level.
	const day = int64(24 * 60 * 60 * 1000)
	p := newTree(t, []*view.ForestNode{
		touchedAt(mkNode("a", "A"), 2*day),
		touchedAt(mkNode("b", "B"), 8*day),
	})
	require.Equal(t, []int64{2 * day, 8 * day}, p.freshSorted)
	assert.Equal(t, 0, p.freshnessLevel(1*day), "older than every tracked value clamps to level 0")
	assert.Equal(t, len(freshnessGlyphs)-1, p.freshnessLevel(99*day), "newer than every tracked value clamps to the top level")
}

func TestTreeFreshnessRankSpreadsClusteredRows(t *testing.T) {
	// Real activity clusters: many rows touched within the last day, one
	// outlier months old. A value-lerp over [min,max] would put nearly every
	// clustered row at the top level and only the outlier at the bottom — the
	// bug this fix addresses. Ranking by position among the distinct visible
	// values spreads the cluster across the ramp instead.
	const day = int64(24 * 60 * 60 * 1000)
	forest := []*view.ForestNode{
		touchedAt(mkNode("outlier", "Outlier"), 1*day), // ~6 months old
		touchedAt(mkNode("r1", "R1"), 180*day),
		touchedAt(mkNode("r2", "R2"), 181*day),
		touchedAt(mkNode("r3", "R3"), 182*day),
		touchedAt(mkNode("r4", "R4"), 183*day),
		touchedAt(mkNode("r5", "R5"), 184*day),
		touchedAt(mkNode("r6", "R6"), 185*day),
	}
	p := newTree(t, forest)

	levels := map[string]int{}
	for _, id := range []string{"outlier", "r1", "r2", "r3", "r4", "r5", "r6"} {
		levels[id] = p.freshnessLevel(p.rows[rowIndex(p, id)].lastTouchedMS)
	}
	assert.Equal(t, 0, levels["outlier"], "the sole old outlier is still the stalest")
	assert.Equal(t, len(freshnessGlyphs)-1, levels["r6"], "the newest clustered row is still the freshest")

	distinct := map[int]bool{}
	for _, l := range levels {
		distinct[l] = true
	}
	assert.GreaterOrEqual(t, len(distinct), 4, "the clustered rows spread across at least 4 distinct levels, not just the two extremes")
}

func rowIndex(p TreePanel, id string) int {
	for i, r := range p.rows {
		if r.thing.ID == id {
			return i
		}
	}
	return -1
}
