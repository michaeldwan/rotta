package tui

import (
	"cmp"
	"fmt"
	"math"
	"slices"
	"strconv"
	"strings"

	"github.com/charmbracelet/bubbles/key"
	"github.com/charmbracelet/bubbles/textinput"
	tea "github.com/charmbracelet/bubbletea"
	"github.com/charmbracelet/lipgloss"

	"github.com/michaeldwan/things/internal/db"
	"github.com/michaeldwan/things/internal/view"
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
	// lastTouchedMS is the MAX updated_at (epoch ms) over the row and its whole
	// child_of subtree — every descendant, regardless of filter or expand state.
	// It drives the leftmost freshness heat glyph.
	lastTouchedMS int64
}

// TreePanel is the left pane. It owns expand/collapse state by ID so the
// view survives data refreshes; selection is also tracked by ID for the
// same reason.
type TreePanel struct {
	forest    []*view.ForestNode
	rows      []treeRow
	collapsed map[string]bool
	cursorID  string
	// showAll flips the default filter off, revealing done/canceled rows.
	// Toggled by the ToggleAll key.
	showAll bool
	// finding is true while the filter input is focused (the header reveals it
	// then); find holds the text input. query drives fuzzy title filtering,
	// composing on top of the showAll filter, and persists after a commit so the
	// filtered tree stays put while the input is blurred. Enter commits (blur,
	// keep query); Esc clears query and blurs.
	finding bool
	find    textinput.Model
	query   string
	width   int
	// freshMin/freshMax bound the lastTouchedMS values across the visible rows,
	// computed once per rebuild. renderRow lerps each row's lastTouchedMS into
	// this span to pick its freshness level. A zero span (one row, or all rows
	// share a timestamp) renders every row at the newest level.
	freshMin int64
	freshMax int64
	height   int
	styles   Styles
	keys     KeyMap
}

func NewTreePanel(styles Styles, keys KeyMap) TreePanel {
	ti := textinput.New()
	ti.Prompt = "/"
	ti.Placeholder = "fuzzy title…"
	return TreePanel{collapsed: map[string]bool{}, find: ti, styles: styles, keys: keys}
}

func (p *TreePanel) SetSize(width, height int) {
	p.width = width
	p.height = height
}

// SetForest replaces the underlying data. Selection (by ID) is preserved if
// still present; otherwise it falls back to the first row.
func (p *TreePanel) SetForest(forest []*view.ForestNode) {
	p.forest = forest
	p.rebuild()
	p.snapCursorToVisible()
}

// snapCursorToVisible keeps the cursor on a real row: if it points at nothing
// or a row the current filter hides, move it to the first visible row (or clear
// it when there are none).
func (p *TreePanel) snapCursorToVisible() {
	if p.cursorVisible() {
		return
	}
	if len(p.rows) > 0 {
		p.cursorID = p.rows[0].thing.ID
	} else {
		p.cursorID = ""
	}
}

func (p TreePanel) SelectedID() string { return p.cursorID }

// SelectedProgress returns the child_of-descendant rollup for the selected row:
// how many descendants are done, the total, and whether the row has any
// children at all. The detail pane reuses this instead of recomputing the
// "N/M done" progress the tree already folds in during rebuild.
func (p TreePanel) SelectedProgress() (done, total int, hasChildren bool) {
	for _, r := range p.rows {
		if r.thing.ID == p.cursorID {
			return r.doneDesc, r.totalDesc, r.hasChildren
		}
	}
	return 0, 0, false
}

// ShowAll reports whether the default done/canceled filter is off (all rows
// shown). The header reads this to describe the active filter state.
func (p TreePanel) ShowAll() bool { return p.showAll }

// Query reports the committed find query (empty when no filter is active). The
// header reads this to render the persistent active-filter indicator, mirroring
// how it reads ShowAll().
func (p TreePanel) Query() string { return p.query }

// Finding reports whether the filter input is focused. app.go consults this so
// a single-rune "q" feeds the query rather than quitting the app, and so the
// header reveals the input.
func (p TreePanel) Finding() bool { return p.finding }

// FindView renders the filter text input. The header places it on its line
// while finding; the tree pane itself never shows it.
func (p TreePanel) FindView() string { return p.find.View() }

// ClearQuery drops a committed filter and rebuilds the unfiltered tree, snapping
// the cursor to a visible row. It returns a SelectionChangedMsg command when the
// cursor moved. app.go calls this for Esc-clears once no other nav layer claims
// the key.
func (p *TreePanel) ClearQuery() tea.Cmd {
	if p.query == "" && !p.finding {
		return nil
	}
	p.finding = false
	p.find.Reset()
	p.find.Blur()
	p.query = ""
	prev := p.cursorID
	p.rebuild()
	p.snapCursorToVisible()
	return p.selectionChanged(prev)
}

// Update handles key input. Returns a SelectionChangedMsg when the cursor
// moves to a different thing.
func (p TreePanel) Update(msg tea.Msg) (TreePanel, tea.Cmd) {
	keyMsg, ok := msg.(tea.KeyMsg)
	if !ok {
		return p, nil
	}
	// While the find overlay is open, keystrokes feed the text input rather than
	// driving the tree, so the user can type a query containing j/k/h/a/etc. Esc
	// clears the query and closes the overlay; everything else edits the query
	// and re-filters live.
	if p.finding {
		return p.updateFinding(keyMsg)
	}
	if key.Matches(keyMsg, p.keys.Find) {
		p.finding = true
		cmd := p.find.Focus()
		return p, cmd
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
	case key.Matches(keyMsg, p.keys.ToggleAll):
		p.showAll = !p.showAll
		p.rebuild()
		// Toggling the filter may have hidden the row the cursor was on.
		p.snapCursorToVisible()
	default:
		return p, nil
	}
	if p.cursorID != prev {
		id := p.cursorID
		return p, func() tea.Msg { return SelectionChangedMsg{ID: id} }
	}
	return p, nil
}

// updateFinding handles key input while the filter input is focused. Esc clears
// the query and blurs the input; Enter commits — it blurs the input but keeps
// the query so the filtered tree persists and focus returns to the tree (the
// caller routes arrows/j/k there). An empty query commits too: it matches
// everything, so committing leaves the unfiltered tree with no indicator. Every
// other key edits the query, after which the tree rebuilds against the new fuzzy
// filter and the cursor snaps to a still-visible row. A cursor move emits a
// SelectionChangedMsg.
func (p TreePanel) updateFinding(keyMsg tea.KeyMsg) (TreePanel, tea.Cmd) {
	if key.Matches(keyMsg, p.keys.ClearFind) {
		return p, p.ClearQuery()
	}
	if key.Matches(keyMsg, p.keys.CommitFind) {
		p.finding = false
		p.find.Blur()
		// query already mirrors find.Value() from prior keystrokes; keep it so the
		// filtered tree stays put. An empty query leaves the tree unfiltered.
		return p, nil
	}
	prev := p.cursorID
	var cmd tea.Cmd
	p.find, cmd = p.find.Update(keyMsg)
	if v := p.find.Value(); v != p.query {
		p.query = v
		p.rebuild()
		p.snapCursorToVisible()
	}
	return p, tea.Batch(cmd, p.selectionChanged(prev))
}

// selectionChanged returns a SelectionChangedMsg command when the cursor moved
// off prev, else nil.
func (p TreePanel) selectionChanged(prev string) tea.Cmd {
	if p.cursorID == prev {
		return nil
	}
	id := p.cursorID
	return func() tea.Msg { return SelectionChangedMsg{ID: id} }
}

func (p TreePanel) View() string {
	// The filter input lives in the header (app.go renders FindView there), so the
	// tree pane is rows only — never covered, shifted, or obscured by the input.
	rendered := p.renderRows(p.height)
	return p.padToHeight(rendered)
}

func (p TreePanel) renderRows(height int) string {
	if len(p.rows) == 0 {
		return p.styles.Dim.Render("(no things)")
	}
	cursorIdx := p.cursorIndex()
	first, last := visibleWindow(cursorIdx, len(p.rows), height)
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
	// Sort siblings (at every level) by subtree-max-actionability so active
	// work floats up with its group intact, then flatten the visible rows. The
	// find-visibility map is built only when a query is active; with no query
	// every node is visible and appendNode short-circuits the lookup.
	var visible map[*view.ForestNode]bool
	if p.query != "" {
		visible = p.computeVisibleMap(p.forest)
	}
	roots := sortNodes(p.forest)
	for _, n := range roots {
		// The default done/canceled filter applies to forest roots only: a
		// terminal root (and its whole subtree) is hidden unless showAll is on or
		// a find query is active. A shown root renders its entire subtree
		// regardless of child status. rootHidden is computed once here and
		// threaded down so descendants never consult their own status.
		rootHidden := !p.showAll && p.query == "" && hiddenStatus(n.Thing)
		p.appendNode(n, 0, rootHidden, visible)
	}
	p.computeFreshnessSpan()
}

// computeFreshnessSpan records the min and max lastTouchedMS across the visible
// rows so renderRow can lerp each row into that span. With no rows the span is
// zeroed; a single row (or rows that all share a timestamp) yields min == max,
// which renderRow treats as a zero span and renders at the newest level.
func (p *TreePanel) computeFreshnessSpan() {
	p.freshMin, p.freshMax = 0, 0
	for i, r := range p.rows {
		if i == 0 {
			p.freshMin, p.freshMax = r.lastTouchedMS, r.lastTouchedMS
			continue
		}
		p.freshMin = min(p.freshMin, r.lastTouchedMS)
		p.freshMax = max(p.freshMax, r.lastTouchedMS)
	}
}

// computeVisibleMap walks the forest once and records, per node, whether its
// own title matches the find query or any descendant does — making appendNode's
// visibility check constant time instead of O(N²). It keys on *view.ForestNode, not
// Thing.ID: the forest is a DAG flattened to a tree, so one thing can appear at
// several positions with its own node, and each occurrence's match state must
// stay independent.
func (p *TreePanel) computeVisibleMap(nodes []*view.ForestNode) map[*view.ForestNode]bool {
	visible := make(map[*view.ForestNode]bool)
	var walk func(*view.ForestNode)
	walk = func(n *view.ForestNode) {
		matches := p.nodeMatches(n)
		for _, c := range n.Children {
			walk(c)
			if visible[c] {
				matches = true
			}
		}
		visible[n] = matches
	}
	for _, n := range nodes {
		walk(n)
	}
	return visible
}

// appendNode appends n's row (and its visible descendants') and returns n's
// subtree progress: the count of child_of descendants and how many are status
// "done", for the plan rollup. Descendants are counted whether or not the node
// is expanded, but only expanded nodes' rows are appended. Counting folds into
// this single traversal so the rollup costs nothing beyond building the rows.
//
// Filtering: rootHidden is decided once at the forest root (terminal status +
// no showAll + no query) and threaded down unchanged. When it's set, the whole
// subtree is suppressed; otherwise only the find query gates rows. The rollup
// counts every child_of descendant regardless of the filter, so "N/M done" is
// unaffected by what's hidden.
func (p *TreePanel) appendNode(n *view.ForestNode, depth int, rootHidden bool, visibleMap map[*view.ForestNode]bool) (done, total int, lastTouchedMS int64) {
	hasChildren := len(n.Children) > 0
	expanded := hasChildren && !p.collapsed[n.Thing.ID]
	// A nil visibleMap means no active query: every node is visible.
	visible := !rootHidden && (visibleMap == nil || visibleMap[n])
	lastTouchedMS = touchedMS(n.Thing)

	rowIdx := -1
	if visible {
		rowIdx = len(p.rows)
		p.rows = append(p.rows, treeRow{
			thing:       n.Thing,
			depth:       depth,
			hasChildren: hasChildren,
			expanded:    expanded,
		})
	}

	// Children appear only when the node itself is shown and expanded; sort
	// them by subtree-max-actionability before recursing so the group's order
	// holds at every level.
	childDepth := depth + 1
	emitChildren := visible && expanded
	children := n.Children
	if emitChildren {
		children = sortNodes(children)
	}
	for _, c := range children {
		total++
		if c.Thing.Status == db.StatusDone {
			done++
		}
		var cDone, cTotal int
		var cTouched int64
		if emitChildren {
			cDone, cTotal, cTouched = p.appendNode(c, childDepth, rootHidden, visibleMap)
		} else {
			cDone, cTotal, cTouched = subtreeProgress(c)
		}
		done += cDone
		total += cTotal
		lastTouchedMS = max(lastTouchedMS, cTouched)
	}
	if rowIdx >= 0 {
		p.rows[rowIdx].doneDesc = done
		p.rows[rowIdx].totalDesc = total
		p.rows[rowIdx].lastTouchedMS = lastTouchedMS
	}
	return done, total, lastTouchedMS
}

// nodeMatches reports whether n's title fuzzy-matches the find query, ignoring
// descendants. An empty query matches every title. Status is not consulted: the
// done/canceled filter is a root-only gate handled in appendNode.
func (p *TreePanel) nodeMatches(n *view.ForestNode) bool {
	return fuzzyMatch(p.query, n.Thing.Title)
}

// terminalStatuses is the done/canceled set the default filter hides, captured
// once so the per-node hiddenStatus check doesn't re-clone db's slice.
var terminalStatuses = db.TerminalStatuses()

// hiddenStatus reports whether a thing is filtered out by default: terminal
// (done/canceled) by raw status or effective_status.
func hiddenStatus(t db.Thing) bool {
	return slices.Contains(terminalStatuses, string(t.Status)) || slices.Contains(terminalStatuses, string(t.EffectiveStatus))
}

// actionabilityRank ranks a thing for the tree-aware default sort: 0 active,
// 1 planned/ready, 2 everything else. Lower floats to the top. The bucket keys
// off raw status (active/planned) and the derived effective_status (ready),
// since a planned thing with no open blocker reads as ready.
func actionabilityRank(t db.Thing) int {
	switch t.Status {
	case db.StatusActive:
		return 0
	case db.StatusPlanned:
		return 1
	}
	if t.EffectiveStatus == db.EffectiveStatusReady {
		return 1
	}
	return 2
}

// cachedSubtreeRank returns the max actionability of a node's whole subtree,
// expressed as the minimum actionabilityRank over the node and all its child_of
// descendants. Results are memoized so sorting does not re-walk subtrees on
// every comparison.
func cachedSubtreeRank(n *view.ForestNode, memo map[*view.ForestNode]int) int {
	if r, ok := memo[n]; ok {
		return r
	}
	r := actionabilityRank(n.Thing)
	for _, c := range n.Children {
		r = min(r, cachedSubtreeRank(c, memo))
	}
	memo[n] = r
	return r
}

// sortNodes returns a copy of nodes ordered by the tree-aware default sort:
// subtree-max-actionability bucket, then today's priority desc, seq asc,
// created_at asc. It returns a new slice so the underlying forest order (and
// the rollup traversal, which walks the original children) is left untouched.
func sortNodes(nodes []*view.ForestNode) []*view.ForestNode {
	out := make([]*view.ForestNode, len(nodes))
	copy(out, nodes)
	memo := make(map[*view.ForestNode]int)
	slices.SortStableFunc(out, func(a, b *view.ForestNode) int {
		return cmp.Or(
			cmp.Compare(cachedSubtreeRank(a, memo), cachedSubtreeRank(b, memo)),
			cmp.Compare(priorityRank(a.Thing), priorityRank(b.Thing)),
			cmp.Compare(seqRank(a.Thing), seqRank(b.Thing)),
			cmp.Compare(a.Thing.CreatedAt, b.Thing.CreatedAt),
		)
	})
	return out
}

// priorityRank mirrors ListRootThings' SQL ordering: critical > high > medium >
// low > unset, as an ascending rank (lower sorts first).
func priorityRank(t db.Thing) int {
	switch propString(t, "priority") {
	case "critical":
		return 0
	case "high":
		return 1
	case "medium":
		return 2
	case "low":
		return 3
	default:
		return 4
	}
}

// seqRank returns the thing's seq as an int for the asc tiebreak; a missing or
// unparseable seq sorts last, matching ListRootThings' NULL-last ordering.
func seqRank(t db.Thing) int {
	s := propString(t, "seq")
	if s == "" {
		return math.MaxInt
	}
	n, err := strconv.Atoi(s)
	if err != nil {
		return math.MaxInt
	}
	return n
}

// subtreeProgress counts a collapsed node's child_of descendants, how many are
// status "done", and the MAX updated_at (epoch ms) over the whole subtree
// including n itself — without appending rows. appendNode handles the expanded
// case inline so it visits each node only once; both paths fold the same three
// values so the rollup and freshness glyph agree regardless of expand state.
func subtreeProgress(n *view.ForestNode) (done, total int, lastTouchedMS int64) {
	lastTouchedMS = touchedMS(n.Thing)
	for _, c := range n.Children {
		total++
		if c.Thing.Status == db.StatusDone {
			done++
		}
		cDone, cTotal, cTouched := subtreeProgress(c)
		done += cDone
		total += cTotal
		lastTouchedMS = max(lastTouchedMS, cTouched)
	}
	return done, total, lastTouchedMS
}

// touchedMS parses a thing's updated_at into epoch ms for the freshness rollup.
// An empty or unparseable timestamp folds in as 0, the same sentinel ParseMS
// uses, so a row missing updated_at simply never lifts its subtree's max.
func touchedMS(t db.Thing) int64 {
	ms, err := db.ParseMS(t.UpdatedAt)
	if err != nil {
		return 0
	}
	return ms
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

// Column widths for the aligned tree row: FRESH · STATUS · TITLE · PRIORITY ·
// AREA. TITLE flexes to fill the remaining width; the rest are fixed so the
// rails line up across rows.
const (
	freshColWidth    = 1
	priorityColWidth = 2
	areaColWidth     = 10
	colGap           = "  "
)

// freshnessLevels is the number of steps in the freshness ramp. Both
// freshnessGlyphs (here) and freshnessRamp (styles.go) are sized by it, so the
// glyph and brightness arrays that freshnessLevel indexes into can't drift out
// of lockstep.
const freshnessLevels = 8

// freshnessGlyphs are the left-block widths for the freshness column, indexed by
// level 0..7: thinnest (oldest) to full (newest). They share the left cell edge
// so the column reads as one continuous vertical line that thickens with
// freshness, rather than a stack of bottom-anchored bars.
var freshnessGlyphs = [freshnessLevels]string{"▏", "▎", "▍", "▌", "▋", "▊", "▉", "█"}

// freshnessLevel maps a row's lastTouchedMS into a 0..7 level by linear
// interpolation across the visible span [freshMin, freshMax]: newest (max) → 7,
// oldest (min) → 0. A zero span (one row, or every row sharing a timestamp)
// renders at the newest level so a single-row tree isn't drawn as "stalest".
// The result is clamped here, at the single index origin, so both the glyph and
// the brightness arrays it feeds are always addressed in range.
func (p TreePanel) freshnessLevel(touchedMS int64) int {
	last := len(freshnessGlyphs) - 1
	span := p.freshMax - p.freshMin
	if span <= 0 {
		return last
	}
	level := int(math.Round(float64(touchedMS-p.freshMin) / float64(span) * float64(last)))
	if level < 0 {
		return 0
	}
	if level > last {
		return last
	}
	return level
}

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

	// FRESH column: glyph height + brightness both encode this row's freshness
	// rank. It leads the row so the gradient reads as a left rail.
	level := p.freshnessLevel(r.lastTouchedMS)
	freshCol := padCol(p.styles.Freshness(level).Render(freshnessGlyphs[level]), freshColWidth)

	// STATUS column: effective_status as a colored word, falling back to raw
	// status if the derivation didn't run.
	status := string(r.thing.EffectiveStatus)
	if status == "" {
		status = string(r.thing.Status)
	}
	status = sanitizeInline(status)
	statusCol := padCol(p.styles.Status(status).Render(status), statusColWidth)

	// PRIORITY / AREA right-rail facets: dim "—" when unset. Facet values are
	// free-form properties, so sanitize them before styling.
	priorityCol := padCol(p.priorityFacet(sanitizeInline(propString(r.thing, "priority"))), priorityColWidth)
	areaCol := padCol(p.facet(sanitizeInline(propString(r.thing, "area")), nil), areaColWidth)

	// TITLE column flexes to the remaining width. Plans carry an N/M-done rollup.
	title := indent + sanitizeInline(r.thing.Title)
	if r.hasChildren {
		title += " " + p.styles.Dim.Render(progressRollup(r.doneDesc, r.totalDesc))
	}
	fixed := freshColWidth + statusColWidth + priorityColWidth + areaColWidth + 4*len(colGap)
	titleWidth := max(p.width-fixed, 1)
	titleCol := padCol(title, titleWidth)

	row := freshCol + colGap + statusCol + colGap + titleCol + colGap + priorityCol + colGap + areaCol
	// On a narrow panel the fixed columns alone exceed p.width; clip to one
	// physical line so the row never wraps, which would break the viewport's
	// one-line-per-row invariant.
	return lipgloss.NewStyle().MaxWidth(p.width).Render(row)
}

// padCol fits content to exactly width display cells on a single line: it
// truncates over-length content (MaxWidth, which clips to one line) and pads
// shorter content (Width). Using Width alone would wrap over-length content
// onto extra physical lines, which breaks both column alignment and the
// one-line-per-row invariant the tree viewport depends on. content is expected
// to be single-line already (renderRow runs raw values through sanitizeInline
// before styling); padCol only sizes it.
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

// priorityFacet renders the priority right-rail facet as a condensed P0–P3
// glyph, keeping the per-priority color. Unset renders the dim "—" placeholder;
// an unknown non-empty value passes through rendered as-is/unstyled, mirroring
// Priority()'s NewStyle() fallback. This is render-only — the stored "priority"
// property (and priorityRank's sort) is untouched.
func (p TreePanel) priorityFacet(value string) string {
	if value == "" {
		return p.styles.Dim.Render("—")
	}
	return p.styles.Priority(value).Render(priorityGlyph(value))
}

// priorityGlyph condenses a priority word to its P0–P3 token: critical→P0,
// high→P1, medium→P2, low→P3. Any other value is returned unchanged.
func priorityGlyph(value string) string {
	switch value {
	case "critical":
		return "P0"
	case "high":
		return "P1"
	case "medium":
		return "P2"
	case "low":
		return "P3"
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

// fuzzyMatch reports whether query is a case-insensitive subsequence of title:
// every query rune appears in title in order, not necessarily contiguously. An
// empty query matches everything (the find overlay is inert until typed into).
func fuzzyMatch(query, title string) bool {
	if query == "" {
		return true
	}
	q := []rune(strings.ToLower(query))
	t := []rune(strings.ToLower(title))
	qi := 0
	for _, r := range t {
		if qi < len(q) && r == q[qi] {
			qi++
		}
	}
	return qi == len(q)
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
