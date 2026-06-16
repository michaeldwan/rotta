package tui

import (
	"encoding/json"
	"strings"
	"testing"

	tea "github.com/charmbracelet/bubbletea"
	"github.com/charmbracelet/lipgloss"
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

func TestTreeRowRendersEffectiveStatusWord(t *testing.T) {
	node := mkNode("a", "Title A")
	node.Thing.Status = "planned"
	node.Thing.EffectiveStatus = "ready"
	p := newTree(t, []*db.TreeNode{node})
	row := stripANSI(p.renderRow(p.rows[0]))
	assert.Contains(t, row, "ready", "effective_status word")
	assert.NotContains(t, row, "planned", "raw status must not appear")
}

func TestTreeRowDropsID(t *testing.T) {
	node := mkNode("01krpyt5krzd7fmzg0fmgpqt6p", "Title A")
	node.Thing.EffectiveStatus = "ready"
	p := newTree(t, []*db.TreeNode{node})
	row := stripANSI(p.renderRow(p.rows[0]))
	assert.NotContains(t, row, "01krpyt5kr", "ID prefix must not appear in the row")
}

func TestTreeRowFacetsDimWhenUnset(t *testing.T) {
	node := mkNode("a", "Title A")
	node.Thing.EffectiveStatus = "ready"
	p := newTree(t, []*db.TreeNode{node})
	row := stripANSI(p.renderRow(p.rows[0]))
	// Unset priority and area each render as a placeholder em dash.
	assert.Equal(t, 2, strings.Count(row, "—"), "unset priority + area render as —; row=%q", row)
}

func TestTreeRowsAreColumnAligned(t *testing.T) {
	short := mkNode("a", "A")
	short.Thing.EffectiveStatus = "ready"
	long := mkNode("b", strings.Repeat("X", 40))
	long.Thing.EffectiveStatus = "blocked"
	p := newTree(t, []*db.TreeNode{short, long})
	// The PRIORITY/AREA right rail must start at the same column on every row,
	// regardless of title width. Locate the em-dash facet column.
	col := func(r treeRow) int {
		return strings.Index(stripANSI(p.renderRow(r)), "—")
	}
	assert.Equal(t, col(p.rows[0]), col(p.rows[1]), "facet columns not aligned across rows")
}

func TestTreeRowStaysSingleLine(t *testing.T) {
	// A title and area both longer than their columns must truncate, never wrap:
	// the viewport assumes exactly one physical line per node.
	node := mkNode("a", strings.Repeat("X", 200))
	node.Thing.EffectiveStatus = "ready"
	node.Thing.Properties = map[string]json.RawMessage{"area": json.RawMessage(`"infrastructure-platform"`)}
	p := NewTreePanel(DefaultStyles(), DefaultKeyMap())
	p.SetSize(60, 100)
	p.SetForest([]*db.TreeNode{node})
	row := p.renderRow(p.rows[0])
	assert.NotContains(t, row, "\n", "row must be a single physical line; got %q", row)
}

func TestTreeRowClipsToPanelWidth(t *testing.T) {
	// On a panel narrower than the fixed columns, the row must still clip to
	// p.width so app.go's Width(leftW) wrap doesn't push it onto a second line.
	node := mkNode("a", "Title")
	node.Thing.EffectiveStatus = "blocked"
	p := NewTreePanel(DefaultStyles(), DefaultKeyMap())
	p.SetSize(20, 100) // 20 < statusColWidth+priorityColWidth+areaColWidth+gaps
	p.SetForest([]*db.TreeNode{node})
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
	c3.Thing.Status = "planned"
	parent := mkNode("p", "Plan", c1, c2, c3)
	p := newTree(t, []*db.TreeNode{parent})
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
	p := newTree(t, []*db.TreeNode{root})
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
	p := newTree(t, []*db.TreeNode{root})
	require.Len(t, p.rows, 3, "expanded: root + mid + gc visible")

	p, _ = p.Update(keypress("h")) // collapse the root plan
	require.Len(t, p.rows, 1, "collapsed: only the root row is visible")
	assert.Equal(t, 1, p.rows[0].doneDesc, "done descendants still counted while collapsed")
	assert.Equal(t, 2, p.rows[0].totalDesc, "total descendants still counted while collapsed")
	row := stripANSI(p.renderRow(p.rows[0]))
	assert.Contains(t, row, "1/2 done", "collapsed plan still shows its rollup; row=%q", row)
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
