package tui

import (
	"fmt"
	"strings"

	"github.com/charmbracelet/bubbles/key"
	tea "github.com/charmbracelet/bubbletea"
	"github.com/charmbracelet/lipgloss"

	"github.com/michaeldwan/things/internal/db"
)

const indentPerLevel = 4

// SelectionChangedMsg is emitted whenever the tree cursor moves to a
// different thing. The detail panel listens for this in app.go.
type SelectionChangedMsg struct {
	ID string
}

// treeRow is a single flattened, currently-visible row in the tree view.
type treeRow struct {
	thing       db.Thing
	depth       int
	hasChildren bool
	expanded    bool
	// doneDesc/totalDesc count the row's child_of descendants for the plan
	// progress rollup ("N/M done"). Only meaningful when hasChildren.
	doneDesc  int
	totalDesc int
}

// TreePanel is the left pane. It owns expand/collapse state by ID so the
// view survives data refreshes; selection is also tracked by ID for the
// same reason.
type TreePanel struct {
	forest    []*db.TreeNode
	rows      []treeRow
	collapsed map[string]bool
	cursorID  string
	width     int
	height    int
	styles    Styles
	keys      KeyMap
}

func NewTreePanel(styles Styles, keys KeyMap) TreePanel {
	return TreePanel{collapsed: map[string]bool{}, styles: styles, keys: keys}
}

func (p *TreePanel) SetSize(width, height int) {
	p.width = width
	p.height = height
}

// SetForest replaces the underlying data. Selection (by ID) is preserved if
// still present; otherwise it falls back to the first row.
func (p *TreePanel) SetForest(forest []*db.TreeNode) {
	p.forest = forest
	p.rebuild()
	if p.cursorID == "" || !p.cursorVisible() {
		if len(p.rows) > 0 {
			p.cursorID = p.rows[0].thing.ID
		} else {
			p.cursorID = ""
		}
	}
}

func (p TreePanel) SelectedID() string { return p.cursorID }

// Update handles key input. Returns a SelectionChangedMsg when the cursor
// moves to a different thing.
func (p TreePanel) Update(msg tea.Msg) (TreePanel, tea.Cmd) {
	keyMsg, ok := msg.(tea.KeyMsg)
	if !ok {
		return p, nil
	}
	prev := p.cursorID
	switch {
	case key.Matches(keyMsg, p.keys.Up):
		p.moveCursor(-1)
	case key.Matches(keyMsg, p.keys.Down):
		p.moveCursor(+1)
	case key.Matches(keyMsg, p.keys.Expand):
		p.toggleExpand()
	case key.Matches(keyMsg, p.keys.Collapse):
		p.collapseOrAscend()
	default:
		return p, nil
	}
	if p.cursorID != prev {
		id := p.cursorID
		return p, func() tea.Msg { return SelectionChangedMsg{ID: id} }
	}
	return p, nil
}

func (p TreePanel) View() string {
	rendered := p.renderRows()
	return p.padToHeight(rendered)
}

func (p TreePanel) renderRows() string {
	if len(p.rows) == 0 {
		return p.styles.Dim.Render("(no things)")
	}
	cursorIdx := p.cursorIndex()
	first, last := visibleWindow(cursorIdx, len(p.rows), p.height)
	var b strings.Builder
	for i := first; i < last; i++ {
		row := p.renderRow(p.rows[i])
		if i == cursorIdx {
			row = p.styles.SelectedRow.Render(row)
		}
		b.WriteString(row)
		if i < last-1 {
			b.WriteByte('\n')
		}
	}
	return b.String()
}

// padToHeight pins the tree to exactly p.height lines so layout stays steady
// regardless of how many rows are currently visible.
func (p TreePanel) padToHeight(content string) string {
	if p.height < 1 {
		return content
	}
	lines := strings.Split(content, "\n")
	for len(lines) < p.height {
		lines = append(lines, "")
	}
	return strings.Join(lines, "\n")
}

func (p *TreePanel) rebuild() {
	p.rows = p.rows[:0]
	for _, n := range p.forest {
		p.appendNode(n, 0)
	}
}

// appendNode appends n's row (and its visible descendants') and returns n's
// subtree progress: the count of child_of descendants and how many are status
// "done", for the plan rollup. Descendants are counted whether or not the node
// is expanded, but only expanded nodes' rows are appended. Counting folds into
// this single traversal so the rollup costs nothing beyond building the rows.
func (p *TreePanel) appendNode(n *db.TreeNode, depth int) (done, total int) {
	hasChildren := len(n.Children) > 0
	expanded := hasChildren && !p.collapsed[n.Thing.ID]
	rowIdx := len(p.rows)
	p.rows = append(p.rows, treeRow{
		thing:       n.Thing,
		depth:       depth,
		hasChildren: hasChildren,
		expanded:    expanded,
	})
	for _, c := range n.Children {
		total++
		if c.Thing.Status == "done" {
			done++
		}
		var cDone, cTotal int
		if expanded {
			cDone, cTotal = p.appendNode(c, depth+1)
		} else {
			cDone, cTotal = subtreeProgress(c)
		}
		done += cDone
		total += cTotal
	}
	p.rows[rowIdx].doneDesc = done
	p.rows[rowIdx].totalDesc = total
	return done, total
}

// subtreeProgress counts a collapsed node's child_of descendants and how many
// are status "done", without appending rows. appendNode handles the expanded
// case inline so it visits each node only once.
func subtreeProgress(n *db.TreeNode) (done, total int) {
	for _, c := range n.Children {
		total++
		if c.Thing.Status == "done" {
			done++
		}
		cDone, cTotal := subtreeProgress(c)
		done += cDone
		total += cTotal
	}
	return done, total
}

func (p *TreePanel) cursorIndex() int {
	for i, r := range p.rows {
		if r.thing.ID == p.cursorID {
			return i
		}
	}
	return 0
}

func (p *TreePanel) cursorVisible() bool {
	for _, r := range p.rows {
		if r.thing.ID == p.cursorID {
			return true
		}
	}
	return false
}

func (p *TreePanel) moveCursor(delta int) {
	idx := p.cursorIndex() + delta
	if idx < 0 {
		idx = 0
	}
	if idx >= len(p.rows) {
		idx = len(p.rows) - 1
	}
	if idx >= 0 && idx < len(p.rows) {
		p.cursorID = p.rows[idx].thing.ID
	}
}

func (p *TreePanel) toggleExpand() {
	idx := p.cursorIndex()
	if idx >= len(p.rows) {
		return
	}
	row := p.rows[idx]
	if !row.hasChildren {
		return
	}
	if p.collapsed[row.thing.ID] {
		delete(p.collapsed, row.thing.ID)
	} else {
		p.collapsed[row.thing.ID] = true
	}
	p.rebuild()
}

// collapseOrAscend: if cursor is on an expanded node, collapse it; otherwise
// move cursor to its parent (most recent shallower row above).
func (p *TreePanel) collapseOrAscend() {
	idx := p.cursorIndex()
	if idx >= len(p.rows) {
		return
	}
	row := p.rows[idx]
	if row.hasChildren && !p.collapsed[row.thing.ID] {
		p.collapsed[row.thing.ID] = true
		p.rebuild()
		return
	}
	for i := idx - 1; i >= 0; i-- {
		if p.rows[i].depth < row.depth {
			p.cursorID = p.rows[i].thing.ID
			return
		}
	}
}

// Column widths for the aligned tree row: STATUS · TITLE · PRIORITY · AREA.
// TITLE flexes to fill the remaining width; the rest are fixed so the rails
// line up across rows.
const (
	priorityColWidth = 8
	areaColWidth     = 10
	colGap           = "  "
)

// statusColWidth fits the longest word the STATUS column can show.
// db.EffectiveStatuses() is the full set rendered there (the four derived
// names plus the raw statuses they fall back to), so widening that enum widens
// the column automatically.
var statusColWidth = maxStatusWidth()

func maxStatusWidth() int {
	w := 0
	for _, s := range db.EffectiveStatuses() {
		w = max(w, len(s))
	}
	return w
}

func (p TreePanel) renderRow(r treeRow) string {
	indent := strings.Repeat(" ", r.depth*indentPerLevel)

	// STATUS column: effective_status as a colored word, falling back to raw
	// status if the derivation didn't run.
	status := r.thing.EffectiveStatus
	if status == "" {
		status = r.thing.Status
	}
	statusCol := padCol(p.styles.Status(status).Render(status), statusColWidth)

	// PRIORITY / AREA right-rail facets: dim "—" when unset.
	priorityCol := padCol(p.facet(propString(r.thing, "priority"), p.styles.Priority), priorityColWidth)
	areaCol := padCol(p.facet(propString(r.thing, "area"), nil), areaColWidth)

	// TITLE column flexes to the remaining width. Plans carry an N/M-done rollup.
	title := indent + r.thing.Title
	if r.hasChildren {
		title += " " + p.styles.Dim.Render(progressRollup(r.doneDesc, r.totalDesc))
	}
	fixed := statusColWidth + priorityColWidth + areaColWidth + 3*len(colGap)
	titleWidth := max(p.width-fixed, 1)
	titleCol := padCol(title, titleWidth)

	row := statusCol + colGap + titleCol + colGap + priorityCol + colGap + areaCol
	// On a narrow panel the fixed columns alone exceed p.width; clip to one
	// physical line so the row never wraps, which would break the viewport's
	// one-line-per-row invariant.
	return lipgloss.NewStyle().MaxWidth(p.width).Render(row)
}

// padCol fits content to exactly width display cells on a single line: it
// truncates over-length content (MaxWidth, which clips to one line) and pads
// shorter content (Width). Using Width alone would wrap over-length content
// onto extra physical lines, which breaks both column alignment and the
// one-line-per-row invariant the tree viewport depends on.
func padCol(content string, width int) string {
	truncated := lipgloss.NewStyle().MaxWidth(width).Render(content)
	return lipgloss.NewStyle().Width(width).Render(truncated)
}

// facet renders a right-rail facet value, styling it via style(value) when a
// styler is given, or dim "—" when the value is unset.
func (p TreePanel) facet(value string, style func(string) lipgloss.Style) string {
	if value == "" {
		return p.styles.Dim.Render("—")
	}
	if style != nil {
		return style(value).Render(value)
	}
	return value
}

// progressRollup formats a plan's descendant progress as "N/M done".
func progressRollup(done, total int) string {
	return fmt.Sprintf("%d/%d done", done, total)
}

// visibleWindow returns [first, last) keeping the cursor in view.
func visibleWindow(cursor, total, height int) (int, int) {
	if height < 1 || total == 0 {
		return 0, 0
	}
	if total <= height {
		return 0, total
	}
	first := cursor - height/2
	if first < 0 {
		first = 0
	}
	last := first + height
	if last > total {
		last = total
		first = last - height
	}
	return first, last
}

func propString(t db.Thing, k string) string {
	raw, ok := t.Properties[k]
	if !ok {
		return ""
	}
	s := string(raw)
	if len(s) >= 2 && s[0] == '"' && s[len(s)-1] == '"' {
		return s[1 : len(s)-1]
	}
	return s
}
