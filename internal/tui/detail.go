package tui

import (
	"fmt"
	"slices"
	"sort"
	"strings"
	"time"

	"github.com/charmbracelet/bubbles/key"
	"github.com/charmbracelet/bubbles/viewport"
	tea "github.com/charmbracelet/bubbletea"
	"github.com/charmbracelet/glamour"
	"github.com/charmbracelet/lipgloss"

	"github.com/michaeldwan/things/internal/db"
	"github.com/michaeldwan/things/internal/id"
)

// dotSep separates inline fields in the detail pane (status parts, provenance
// fields). Rendered dim by the caller where it isn't already inside a dim block.
const dotSep = "  ·  "

// inheritedItem is one entry of inherited context: an ancestor plan's body
// (Kind == "") or a comment pinned to an ancestor (Kind == "comment").
// Mirrors view.InheritedEntry so the pane renders the same surface the CLI's
// `things show` assembles.
type inheritedItem struct {
	ID        string
	Title     string
	Body      string
	Kind      string // "" for an ancestor body, "comment" for an ancestor note
	CreatedAt string
	CreatedBy string
	Session   string
}

// commentItem is a comment homed directly on the selected thing — the agent's
// narration channel, rendered as the thread at the bottom of the pane.
type commentItem struct {
	ID        string
	Body      string
	CreatedAt string
	CreatedBy string
	Session   string
	// FromStatus/ToStatus tag a comment routed from a status transition. A
	// non-empty ToStatus marks the comment as a lifecycle entry: it renders as
	// the normal byline+body note plus a prominent {from} → {to} ornament above
	// the byline. FromStatus is empty for a terminal-on-create transition.
	FromStatus db.Status
	ToStatus   db.Status
}

// detailData is everything the pane renders for one selection. The parent model
// fills it off the main goroutine from view.Compose and hands it over via
// SetData.
type detailData struct {
	thing     db.Thing
	comments  []commentItem
	inherited []inheritedItem
	doneDesc  int
	totalDesc int
	// hasChildren distinguishes a leaf (no progress line) from a plan whose
	// children roll up to "N/M done".
	hasChildren bool
}

// DetailPanel renders the currently selected thing as an opinionated view atop
// `things show`: outcome headline, state block, body, inherited context, edges,
// and the comment thread. Content lives in a scrollable viewport so the pane can
// run taller than the screen.
type DetailPanel struct {
	data     detailData
	hasThing bool
	vp       viewport.Model
	width    int
	height   int
	styles   Styles
	// curID is the ID of the currently rendered selection. SetData resets the
	// scroll to the top only when this changes, so a background poll refresh of
	// the same selection keeps the reader's scroll position.
	curID string
	// focusables are the structured-edge rows the up/down motion can land on, in
	// top-to-bottom content order. Each carries the edge target's id and the
	// absolute content line where its row begins. Rebuilt on every render so the
	// line positions stay in sync with the rendered content.
	focusables []focusableEdge
	// focusIdx indexes focusables for the currently highlighted edge, or -1 when
	// no edge is focused (the motion is scrolling plain content).
	focusIdx int
}

// focusableEdge is one structured-edge row the detail's up/down motion can land
// on: a dive target id and the content line where the row is rendered.
type focusableEdge struct {
	targetID string
	line     int
}

func NewDetailPanel(styles Styles) DetailPanel {
	return NewDetailPanelWithKeys(styles, DefaultKeyMap())
}

// NewDetailPanelWithKeys builds a panel whose viewport scrolls on the given
// keymap's ScrollUp/ScrollDown bindings rather than the viewport's default
// j/k/h/l (which the tree owns).
func NewDetailPanelWithKeys(styles Styles, keys KeyMap) DetailPanel {
	vp := viewport.New(0, 0)
	// The dedicated scroll keys (ctrl+u/d, pgup/pgdn, b, space) scroll the detail
	// in both focus states. Up/Down also bind j/k and the arrows so that when the
	// detail is focused those keys scroll the viewport; the parent only routes
	// them here while focus is on the detail, so the tree keeps them otherwise.
	up := mergeBindings(keys.ScrollUp, keys.Up)
	down := mergeBindings(keys.ScrollDown, keys.Down)
	vp.KeyMap.Up = up
	vp.KeyMap.Down = down
	vp.KeyMap.PageUp = keys.ScrollUp
	vp.KeyMap.PageDown = keys.ScrollDown
	vp.KeyMap.HalfPageUp = keys.ScrollUp
	vp.KeyMap.HalfPageDown = keys.ScrollDown
	return DetailPanel{styles: styles, vp: vp, focusIdx: -1}
}

func (p *DetailPanel) SetSize(width, height int) {
	p.width = width
	p.height = height
	p.vp.Width = width
	p.vp.Height = height
	if p.hasThing {
		p.rebuild()
	}
}

// mergeBindings returns one binding carrying the union of every input binding's
// keys, used to overlay the tree's Up/Down keys onto the detail's scroll keys so
// j/k and the arrows scroll the viewport when the detail is focused.
func mergeBindings(bindings ...key.Binding) key.Binding {
	var keys []string
	for _, b := range bindings {
		keys = append(keys, b.Keys()...)
	}
	return key.NewBinding(key.WithKeys(keys...))
}

// SetData replaces the rendered content. It resets the scroll to the top only
// when the selection ID changes, so a new selection opens at the headline while
// a background poll refresh of the same selection preserves the reader's scroll
// position. A changed subject also drops any edge focus, since the focusable
// rows belong to the previous subject.
func (p *DetailPanel) SetData(data detailData) {
	changed := data.thing.ID != p.curID
	if changed {
		p.focusIdx = -1
	}
	p.applyData(data)
	if changed {
		p.vp.GotoTop()
	}
}

// SetDataAtOffset replaces the rendered content for a popped-back subject and
// restores a saved scroll offset instead of resetting to the top. Used when an
// Esc-pop's async reload lands: the back-stack saved the offset on push, and it
// is re-applied here so the reader returns to where they left the parent. Edge
// focus is cleared because the focusable rows are rebuilt for this subject.
func (p *DetailPanel) SetDataAtOffset(data detailData, offset int) {
	p.focusIdx = -1
	p.applyData(data)
	p.vp.SetYOffset(offset)
}

// applyData performs the common data swap and rebuild shared by SetData and
// SetDataAtOffset.
func (p *DetailPanel) applyData(data detailData) {
	p.data = data
	p.hasThing = true
	p.curID = data.thing.ID
	p.rebuild()
}

// Offset returns the current vertical scroll offset, read when a dive pushes the
// current subject onto the back-stack so the position can be restored on pop.
func (p DetailPanel) Offset() int { return p.vp.YOffset }

// Clear empties the panel.
func (p *DetailPanel) Clear() {
	p.data = detailData{}
	p.hasThing = false
	p.curID = ""
	p.focusIdx = -1
	p.focusables = nil
	p.vp.SetContent("")
	p.vp.GotoTop()
}

// rebuild renders the content and recomputes the focusable-edge positions,
// preserving any active edge focus by IDENTITY: the focused edge's target id is
// re-found in the rebuilt list, not its old index. A background poll that adds
// or removes edges would otherwise leave focusIdx pointing at a different edge,
// silently changing the Enter dive target; when the focused edge is gone, focus
// drops. Pointer receiver because it mutates p.focusables and the viewport.
//
// Edge highlight (renderEdges reads focusIdx) doesn't change line counts, so the
// positions are stable across a re-resolve. The common keypress path resolves to
// the same index and renders once; only a poll that actually reorders/removes
// edges triggers a corrective second render.
func (p *DetailPanel) rebuild() {
	var focusedID string
	if p.focusIdx >= 0 && p.focusIdx < len(p.focusables) {
		focusedID = p.focusables[p.focusIdx].targetID
	}
	content, focusables := p.renderContent()
	p.focusables = focusables
	resolved := -1
	if focusedID != "" {
		for i, e := range focusables {
			if e.targetID == focusedID {
				resolved = i
				break
			}
		}
	}
	if resolved != p.focusIdx {
		// The focused edge moved index (or vanished): re-render so the highlight
		// matches the resolved row.
		p.focusIdx = resolved
		content, _ = p.renderContent()
	}
	p.vp.SetContent(content)
}

// RefreshTimes re-renders the pane from its retained data against the current
// clock, so relative timestamps ("2m ago") advance while the underlying data is
// unchanged. This is a draw, not a load: it reads no DB, only re-formats what is
// already in p.data. rebuild preserves scroll position and edge focus. No-op when
// the pane is empty, so a redraw tick with nothing selected costs nothing.
func (p *DetailPanel) RefreshTimes() {
	if !p.hasThing {
		return
	}
	p.rebuild()
}

// Update forwards scroll keys to the viewport. The parent routes input here only
// when it isn't consumed by the tree or app-level bindings.
func (p DetailPanel) Update(msg tea.Msg) (DetailPanel, tea.Cmd) {
	var cmd tea.Cmd
	p.vp, cmd = p.vp.Update(msg)
	return p, cmd
}

// edgeVisible reports whether the focusable edge at content line `line` is fully
// visible in the viewport — its single row sits within [YOffset, YOffset+Height).
func (p DetailPanel) edgeVisible(line int) bool {
	return line >= p.vp.YOffset && line < p.vp.YOffset+p.vp.Height
}

// MoveFocus drives the unified up/down motion: a single press either lands focus
// on the next structured edge in the press direction (when that edge is already
// fully visible) or scrolls the viewport one line toward it. One press never both
// lands focus and steps past it. Down is the press direction when down is true,
// up otherwise. With no focusable edges the motion is pure scrolling. The panel
// re-renders after a focus change so the highlight moves with it.
func (p DetailPanel) MoveFocus(down bool) DetailPanel {
	if len(p.focusables) == 0 {
		p.scroll(down)
		return p
	}
	if down {
		return p.moveDown()
	}
	return p.moveUp()
}

func (p DetailPanel) moveDown() DetailPanel {
	cand := -1
	if p.focusIdx >= 0 {
		// Already focused: the next edge in the down direction is the following one.
		if p.focusIdx+1 < len(p.focusables) {
			cand = p.focusIdx + 1
		} else {
			// On the last edge: this press steps past it into the content below.
			p.focusIdx = -1
			p.rebuild()
			p.scroll(true)
			return p
		}
	} else {
		// Unfocused: the next edge down is the first one not yet scrolled past above.
		for i, e := range p.focusables {
			if e.line >= p.vp.YOffset {
				cand = i
				break
			}
		}
	}
	if cand < 0 {
		// No edge remains below; just scroll.
		p.scroll(true)
		return p
	}
	if p.edgeVisible(p.focusables[cand].line) {
		p.focusIdx = cand
		p.rebuild()
		return p
	}
	p.scroll(true)
	return p
}

func (p DetailPanel) moveUp() DetailPanel {
	cand := -1
	if p.focusIdx >= 0 {
		if p.focusIdx-1 >= 0 {
			cand = p.focusIdx - 1
		} else {
			// On the first edge: this press steps past it into the content above.
			p.focusIdx = -1
			p.rebuild()
			p.scroll(false)
			return p
		}
	} else {
		// Unfocused: the next edge up is the last one not yet scrolled past below.
		for i, v := range slices.Backward(p.focusables) {
			if v.line < p.vp.YOffset+p.vp.Height {
				cand = i
				break
			}
		}
	}
	if cand < 0 {
		p.scroll(false)
		return p
	}
	if p.edgeVisible(p.focusables[cand].line) {
		p.focusIdx = cand
		p.rebuild()
		return p
	}
	p.scroll(false)
	return p
}

// scroll moves the viewport one line in the press direction.
func (p *DetailPanel) scroll(down bool) {
	if down {
		p.vp.SetYOffset(p.vp.YOffset + 1)
	} else {
		p.vp.SetYOffset(p.vp.YOffset - 1)
	}
}

// FocusedTarget returns the dive target id of the currently focused structured
// edge and whether an edge is focused. Enter on a focused edge dives into this
// target.
func (p DetailPanel) FocusedTarget() (string, bool) {
	if p.focusIdx < 0 || p.focusIdx >= len(p.focusables) {
		return "", false
	}
	return p.focusables[p.focusIdx].targetID, true
}

func (p DetailPanel) View() string {
	if !p.hasThing {
		return p.styles.Dim.Render("(no selection)")
	}
	return p.vp.View()
}

// contentWidth is the wrap width for rendered sections. The viewport reserves no
// horizontal frame, so it matches the panel width (min 1).
func (p DetailPanel) contentWidth() int {
	if p.width < 1 {
		return 80
	}
	return p.width
}

// renderContent assembles the full pane content as a single string for the
// viewport and returns the focusable structured-edge rows with their absolute
// content line positions. Order matches the spec: headline (outcome + title +
// id), state block, body, inherited context, edges, comment thread. Only the
// edges section contributes focusables; everything else is plain content the
// up/down motion scrolls past.
func (p DetailPanel) renderContent() (string, []focusableEdge) {
	t := p.data.thing
	w := p.contentWidth()
	// One Glamour renderer for the whole pass — every markdown block (body,
	// comments, inherited bodies) shares the same width, so building it once
	// avoids reconstructing a TermRenderer per block. A nil renderer (build
	// error) makes md fall back to raw text.
	md, _ := NewMarkdownRenderer(w)

	// One clock read for the whole pass so every timestamp in the frame — the
	// provenance block, comment bylines, and inherited-comment provenance — is
	// computed against the same now and renders identically.
	now, loc := time.Now(), time.Local

	// Adaptive id prefixes over every ref id shown in this pane (edge neighbors +
	// inherited-context sources); the main thing's own id renders in full, so it
	// stays out of the set.
	prefixes := id.ShortestPrefixes(p.visibleRefIDs())

	type section struct {
		text  string
		edges []focusableEdge // edge rows, lines relative to this section's start
	}
	var sections []section
	add := func(s string) {
		if s != "" {
			sections = append(sections, section{text: s})
		}
	}
	add(p.renderHeadline(t, w))
	add(p.renderState(t, now, loc))
	add(p.renderReasons(t, prefixes))
	add(p.renderBodySection(t.Body, md))
	add(p.renderInherits(md, prefixes, now, loc))
	if text, edges := p.renderEdges(t, prefixes); text != "" {
		sections = append(sections, section{text: text, edges: edges})
	}
	add(p.renderComments(md, now, loc))

	// The separator joins sections with a leading newline, the rule line, then a
	// blank line: three lines between one section's last line and the next
	// section's first line.
	const sepLines = 3
	sep := "\n" + p.styles.Separator.Render(strings.Repeat("─", w)) + "\n\n"

	var b strings.Builder
	var focusables []focusableEdge
	line := 0 // absolute content line where the next section starts
	for i, s := range sections {
		if i > 0 {
			b.WriteString(sep)
			line += sepLines
		}
		for _, e := range s.edges {
			focusables = append(focusables, focusableEdge{targetID: e.targetID, line: line + e.line})
		}
		b.WriteString(s.text)
		line += strings.Count(s.text, "\n")
	}
	return b.String(), focusables
}

// renderHeadline puts the title and full ID above the detail. Goals carry the
// value-bearing outcome and verification in renderState.
func (p DetailPanel) renderHeadline(t db.Thing, _ int) string {
	var b strings.Builder
	b.WriteString(p.styles.Title.Render(sanitizeInline(t.Title)))
	b.WriteByte('\n')
	b.WriteString(p.styles.ID.Render(sanitizeInline(t.ID)))
	return b.String()
}

// renderState is the colored at-a-glance line: type, status + frontier, then
// priority/tags, then the plan progress rollup and goals checklist.
func (p DetailPanel) renderState(t db.Thing, now time.Time, loc *time.Location) string {
	var b strings.Builder

	// Type leads: it says what the row IS, and every other part on this line
	// (status, frontier, progress) only makes sense once you know that.
	parts := []string{"type: " + sanitizeInline(string(t.Type))}
	status := sanitizeInline(string(t.Status))
	parts = append(parts, "status: "+p.styles.Status(status).Render(status))
	if t.Frontier != "" && string(t.Frontier) != string(t.Status) {
		eff := sanitizeInline(string(t.Frontier))
		parts = append(parts, "effective: "+p.styles.Status(eff).Render(eff))
	}
	// Claimed rides alongside the frontier value (a separate signal since
	// migration 032), rendered as its own marker rather than a status recolor.
	if t.Claimed {
		parts = append(parts, p.styles.Claimed.Render("claimed"))
	}
	if t.Stale {
		parts = append(parts, p.styles.Stale.Render("stale"))
	}
	parts = append(parts, "priority: "+p.styles.Priority(t.Priority).Render(priorityGlyph(t.Priority)))
	if len(t.Tags) > 0 {
		parts = append(parts, "tags: "+sanitizeInline(strings.Join(t.Tags, ", ")))
	}
	if p.data.hasChildren {
		parts = append(parts, "progress: "+progressRollup(p.data.doneDesc, p.data.totalDesc))
	}
	b.WriteString(strings.Join(parts, p.styles.Dim.Render(dotSep)))

	if prov := provenanceBlock(t, now, loc); prov != "" {
		b.WriteByte('\n')
		b.WriteString(p.styles.Dim.Render(prov))
	}

	if len(t.Goals) > 0 {
		b.WriteString("\n\n")
		b.WriteString(renderGoals(t.Goals, p.contentWidth(), p.styles))
	}
	return b.String()
}

// goalStateMarker is the leading glyph for a goal's derived review state,
// read-only in this pane (no stamping UI): "○" declared (not yet reviewed),
// "◐" approved (reviewed, not yet built), "✓" achieved (verified done). An
// unrecognized state (forward-compat) falls back to "?" rather than guessing.
func goalStateMarker(state string) string {
	switch state {
	case "declared":
		return "○"
	case "approved":
		return "◐"
	case "achieved":
		return "✓"
	default:
		return "?"
	}
}

// renderGoals renders a thing's goals as a stacked, read-only checklist: one
// block per goal with a leading state marker, the outcome as the headline, the
// verification indented below it, and a stale flag when the goal text or
// committed work moved past what its latest stamp bound (db.Goal.IsStale).
// Goals are the single source for a thing's value and verification. Pure function (no
// viewport/focus state) so it's directly unit-testable; goals are pre-ordered
// by position (GetGoals ORDER BY position, id), rendered in that order.
func renderGoals(goals []db.Goal, w int, styles Styles) string {
	var b strings.Builder
	b.WriteString(styles.Dim.Render("GOALS"))
	for _, g := range goals {
		b.WriteByte('\n')
		marker := goalStateMarker(g.State)
		headline := marker + " " + sanitizeInline(g.Outcome) + " (" + sanitizeInline(g.State) + ")"
		if g.IsStale {
			headline += "  " + styles.Ornament.Render("[STALE]")
		}
		b.WriteString(wrap(headline, w))
		if v := strings.TrimSpace(g.Verification); v != "" {
			b.WriteByte('\n')
			b.WriteString(styles.Dim.Render(indentVerification(sanitizeInline(v), w)))
		}
	}
	return b.String()
}

// goalVerificationIndent is the left pad under a goal's outcome headline that
// sets the verification off as subordinate detail. Every wrapped line of the
// verification carries it, so a verification that spans multiple lines stays
// aligned rather than only its first line being indented.
const goalVerificationIndent = "    "

// indentVerification wraps a goal's verification to fit within w including the
// indent, then prefixes every resulting line with goalVerificationIndent so the
// whole block sits under the outcome. Wrapping to w minus the indent width keeps
// the indented lines within w; a width too small to indent (w <= indent) falls
// back to wrapping at w with no indent rather than producing negative width.
func indentVerification(v string, w int) string {
	iw := len(goalVerificationIndent)
	if w <= iw {
		return wrap(v, w)
	}
	wrapped := wrap(v, w-iw)
	return goalVerificationIndent + strings.ReplaceAll(wrapped, "\n", "\n"+goalVerificationIndent)
}

// provenanceBlock is the dim "created / updated / by" block beneath the status
// line: aligned labels with each time in the shared adaptive format. Returns ""
// when neither timestamp is present. now/loc are injected so tests can pin them.
func provenanceBlock(t db.Thing, now time.Time, loc *time.Location) string {
	created := strings.TrimSpace(t.CreatedAt)
	updated := strings.TrimSpace(t.UpdatedAt)
	if created == "" && updated == "" {
		return ""
	}
	var b strings.Builder
	if created != "" {
		b.WriteString("created  ")
		b.WriteString(formatTime(created, now, loc))
	}
	if updated != "" {
		if b.Len() > 0 {
			b.WriteString(dotSep)
		}
		b.WriteString("updated  ")
		b.WriteString(formatTime(updated, now, loc))
	}
	if by := sanitizeInline(t.UpdatedBy); by != "" {
		b.WriteString(dotSep)
		b.WriteString("by  ")
		b.WriteString(by)
	}
	return b.String()
}

func (p DetailPanel) renderBodySection(body string, md *glamour.TermRenderer) string {
	if strings.TrimSpace(body) == "" {
		return p.styles.Dim.Render("(no body)")
	}
	return renderBodyBlock(md, body)
}

// renderBodyBlock renders a markdown body and trims trailing newlines so it
// sits cleanly between separators and other blocks.
func renderBodyBlock(md *glamour.TermRenderer, body string) string {
	return strings.TrimRight(renderMarkdown(md, body), "\n")
}

// renderMarkdown renders s with the shared renderer, returning the raw input
// when the renderer is nil or errors so content is never dropped. s is stripped
// of terminal control chars first — it's the single funnel for every body
// (thing body, inherited bodies, comment bodies) reaching the pane.
func renderMarkdown(md *glamour.TermRenderer, s string) string {
	s = sanitizeMultiline(s)
	if md == nil {
		return s
	}
	out, err := md.Render(s)
	if err != nil {
		return s
	}
	return out
}

// renderEdges emits the structured-edge section as a header line followed by one
// row per edge, returning the section text and each row's focusable descriptor
// (dive target id + section-relative line). These edge rows are the only
// focusable content in the pane; the row at index p.focusIdx is highlighted.
// The line counter tracks the section-relative position of each row so the
// caller can offset them to absolute content lines.
func (p DetailPanel) renderEdges(t db.Thing, prefixes map[string]string) (string, []focusableEdge) {
	if t.Edges == nil {
		return "", nil
	}
	var b strings.Builder
	b.WriteString(p.styles.Title.Render("Edges"))
	line := 0 // section-relative line; the header is line 0
	var focusables []focusableEdge
	writeGroup := func(arrow string, byType map[string][]db.EdgeRef) {
		types := make([]string, 0, len(byType))
		for k := range byType {
			types = append(types, k)
		}
		sort.Strings(types)
		for _, typ := range types {
			refs := append([]db.EdgeRef(nil), byType[typ]...)
			sort.Slice(refs, func(i, j int) bool { return refs[i].ID < refs[j].ID })
			for _, r := range refs {
				line++
				idx := len(focusables)
				row := fmt.Sprintf("  %s %s %s (%s)", typ, arrow, sanitizeInline(r.Title), displayID(prefixes, r.ID))
				if idx == p.focusIdx {
					row = p.styles.EdgeFocused.Render(row)
				}
				b.WriteByte('\n')
				b.WriteString(row)
				focusables = append(focusables, focusableEdge{targetID: r.ID, line: line})
			}
		}
	}
	writeGroup("→", t.Edges.Outgoing)
	writeGroup("←", t.Edges.Incoming)
	if len(focusables) == 0 {
		return "", nil
	}
	return b.String(), focusables
}

// renderInherits shows inherited context with provenance: ancestor plan BODIES
// (the framing a leaf inherits) and comments pinned to ancestors. Each entry is
// labeled with its source thing's title and full ID so the provenance is plain.
func (p DetailPanel) renderInherits(md *glamour.TermRenderer, prefixes map[string]string, now time.Time, loc *time.Location) string {
	if len(p.data.inherited) == 0 {
		return ""
	}
	var b strings.Builder
	b.WriteString(p.styles.Title.Render("Inherited context"))
	for _, e := range p.data.inherited {
		b.WriteString("\n\n")
		if e.Kind == "comment" {
			b.WriteString(p.styles.Dim.Render(fmt.Sprintf("comment on %s (%s)%s", sanitizeInline(e.Title), displayID(prefixes, e.ID), provenanceSuffix(e.CreatedBy, e.Session, e.CreatedAt, now, loc))))
		} else {
			b.WriteString(p.styles.Dim.Render(fmt.Sprintf("from %s (%s)", sanitizeInline(e.Title), displayID(prefixes, e.ID))))
		}
		if strings.TrimSpace(e.Body) != "" {
			b.WriteByte('\n')
			b.WriteString(renderBodyBlock(md, e.Body))
		}
	}
	return b.String()
}

// renderComments is the social-feed thread: each comment with author / session /
// time, then its rendered body. This is the agent's narration channel and the
// main event for "watch agents."
func (p DetailPanel) renderComments(md *glamour.TermRenderer, now time.Time, loc *time.Location) string {
	var b strings.Builder
	b.WriteString(p.styles.Title.Render(fmt.Sprintf("Comments (%d)", len(p.data.comments))))
	if len(p.data.comments) == 0 {
		b.WriteByte('\n')
		b.WriteString(p.styles.Dim.Render("(no comments yet)"))
		return b.String()
	}
	for _, c := range p.data.comments {
		b.WriteString("\n\n")
		// A lifecycle comment (ToStatus non-empty) wears a prominent {from} → {to}
		// ornament above its byline; otherwise it renders exactly like a plain note.
		if c.ToStatus != "" {
			b.WriteString(p.styles.Ornament.Render(transitionOrnament(c)))
			b.WriteByte('\n')
		}
		b.WriteString(p.styles.Dim.Render(commentByline(c.CreatedBy, c.Session, c.CreatedAt, now, loc)))
		if strings.TrimSpace(c.Body) != "" {
			b.WriteByte('\n')
			b.WriteString(renderBodyBlock(md, c.Body))
		}
	}
	return b.String()
}

// transitionOrnament is the "{from} → {to}" status-change badge shown above a
// lifecycle comment's byline. The "{from} →" prefix is omitted for a
// terminal-on-create transition, where FromStatus is empty.
func transitionOrnament(c commentItem) string {
	transition := sanitizeInline(string(c.ToStatus))
	if c.FromStatus != "" {
		transition = sanitizeInline(string(c.FromStatus)) + " → " + transition
	}
	return transition
}

// bylineParts collects the non-empty author / session / time fields in feed
// order, sanitizing them for the single-line byline. Both the comment-thread
// byline and the ancestor-comment provenance suffix build on this, and the time
// renders through the shared formatTime so it matches the rest of the pane.
func bylineParts(author, session, createdAt string, now time.Time, loc *time.Location) []string {
	author, session = sanitizeInline(author), sanitizeInline(session)
	createdAt = sanitizeInline(formatTime(strings.TrimSpace(createdAt), now, loc))
	var parts []string
	if author != "" {
		parts = append(parts, author)
	}
	if session != "" {
		parts = append(parts, "session "+session)
	}
	if createdAt != "" {
		parts = append(parts, createdAt)
	}
	return parts
}

// commentByline formats a comment's author / session / time as the feed header.
// An empty author shows as "unknown" so the line is always identifiable.
func commentByline(author, session, createdAt string, now time.Time, loc *time.Location) string {
	parts := bylineParts(author, session, createdAt, now, loc)
	if author == "" {
		parts = append([]string{"unknown"}, parts...)
	}
	return strings.Join(parts, " · ")
}

// provenanceSuffix appends "— author · session · time" to an ancestor comment's
// label, omitting empty fields. Returns "" when nothing is known.
func provenanceSuffix(author, session, createdAt string, now time.Time, loc *time.Location) string {
	parts := bylineParts(author, session, createdAt, now, loc)
	if len(parts) == 0 {
		return ""
	}
	return " — " + strings.Join(parts, " · ")
}

// wrap soft-wraps plain text (used for the non-markdown outcome headline) to the
// given width with lipgloss so the headline never overflows the pane.
func wrap(s string, w int) string {
	if w < 1 {
		return s
	}
	return lipgloss.NewStyle().Width(w).Render(s)
}

// visibleRefIDs collects every ref id shown in the detail pane — edge neighbors
// (both directions) and inherited-context sources — as the set the adaptive id
// prefixes are computed unique over. The main thing's own id renders in full
// (renderHeadline) and is not part of this set.
func (p DetailPanel) visibleRefIDs() []string {
	var ids []string
	if t := p.data.thing; t.Edges != nil {
		for _, byType := range []map[string][]db.EdgeRef{t.Edges.Outgoing, t.Edges.Incoming} {
			for _, refs := range byType {
				for _, r := range refs {
					ids = append(ids, r.ID)
				}
			}
		}
	}
	for _, e := range p.data.inherited {
		ids = append(ids, e.ID)
	}
	for _, r := range p.data.thing.FrontierReasons {
		ids = append(ids, r.ThingID)
	}
	return ids
}

// reasonNames builds a thing_id → display-name lookup for the ids a thing's
// FrontierReasons point at. A reason's ThingID is the row responsible, and it
// can be any of four things, so four sources feed the map and the caller never
// branches on the reason type:
//
//   - an open blocker or child — an edge neighbor, from t.Edges;
//   - a goal (goal_unapproved carries the goal id) — from t.Goals;
//   - the thing itself (no_goals) — its own title;
//   - a child_of ancestor (ancestor_unapproved) — from `inherited`, which
//     carries every ancestor, not just the direct parent, so an ancestor
//     several hops up still resolves to a title instead of a bare id.
//
// An open_descendant reason usually names a direct child_of child, so it
// resolves as an edge neighbor — except when the observation hangs further
// down, under any row at any depth, which no source here carries. That row
// falls back to a bare id, the same as any unresolvable ref.
//
// Mirrors web/src/components/Detail.tsx's nameForReasons.
func reasonNames(t db.Thing, inherited []inheritedItem) map[string]string {
	names := map[string]string{t.ID: t.Title}
	for _, e := range inherited {
		if e.Kind == "" {
			names[e.ID] = e.Title
		}
	}
	if t.Edges != nil {
		for _, byType := range []map[string][]db.EdgeRef{t.Edges.Outgoing, t.Edges.Incoming} {
			for _, refs := range byType {
				for _, r := range refs {
					names[r.ID] = r.Title
				}
			}
		}
	}
	for _, g := range t.Goals {
		names[g.ID] = g.Outcome
	}
	return names
}

// renderReasons emits the "Frontier reasons" section: what the thing's derived
// Frontier is standing on, one row per db.FrontierReason. Usually that is what
// holds it blocked; on a reviewable plan it is the open observations waiting for
// review, which do not block anything. The header stays neutral for that reason
// — "Blocked by" would have been a lie on the reviewable case.
// Like renderEdges, it
// iterates the raw `Type` string rather than switching on a hardcoded enum —
// a reason vocabulary change flows through as data with no edit here (see
// docs/ARCHITECTURE.md on single-writer vocabularies). A reason that doesn't
// point at another row is dimmed: one of this thing's own goals
// (goal_unapproved carries the goal id, not a thing id, and the goal is already
// shown in the state block above), or this thing itself (no_goals says the row
// you are looking at is what needs editing). Every other reason names the
// responsible thing by title + id prefix. Detected structurally — id ∈ our
// goals, or id == our id — never by matching the type string, so the reason
// vocabulary stays data. Not focusable: unlike Edges, these rows don't
// currently support Enter-to-dive.
func (p DetailPanel) renderReasons(t db.Thing, prefixes map[string]string) string {
	if len(t.FrontierReasons) == 0 {
		return ""
	}
	notAnotherRow := map[string]bool{t.ID: true}
	for _, g := range t.Goals {
		notAnotherRow[g.ID] = true
	}
	names := reasonNames(t, p.data.inherited)
	var b strings.Builder
	b.WriteString(p.styles.Title.Render("Frontier reasons"))
	for _, r := range t.FrontierReasons {
		b.WriteByte('\n')
		name := sanitizeInline(names[r.ThingID])
		row := fmt.Sprintf("  %s: %s (%s)", string(r.Type), name, displayID(prefixes, r.ThingID))
		if notAnotherRow[r.ThingID] {
			row = p.styles.Dim.Render(row)
		}
		b.WriteString(row)
	}
	return b.String()
}

// displayID renders a ref id as its adaptive shortest-unique-prefix (from the
// precomputed map) and sanitizes it. Existing rows may contain ids from older
// formats, and this is a single-line label like any other rendered DB string. An
// id missing from the
// map (not in the visible set) falls back to itself.
func displayID(prefixes map[string]string, id string) string {
	if short, ok := prefixes[id]; ok {
		id = short
	}
	return sanitizeInline(id)
}
