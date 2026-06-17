package tui

import (
	"fmt"
	"sort"
	"strings"

	"github.com/charmbracelet/bubbles/key"
	"github.com/charmbracelet/bubbles/viewport"
	tea "github.com/charmbracelet/bubbletea"
	"github.com/charmbracelet/glamour"
	"github.com/charmbracelet/lipgloss"

	"github.com/michaeldwan/things/internal/db"
)

// inheritedItem is one entry of inherited context: an ancestor plan's body
// (Kind == "") or a comment pinned to an ancestor (Kind == "comment").
// Mirrors cmd/things/show.go's inheritedEntry so the pane renders the same
// surface the CLI's `things show` assembles.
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
}

// detailData is everything the pane renders for one selection. The parent model
// assembles it off the main goroutine (mirroring buildShowResponse) and hands it
// over via SetData.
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
	return DetailPanel{styles: styles, vp: vp}
}

func (p *DetailPanel) SetSize(width, height int) {
	p.width = width
	p.height = height
	p.vp.Width = width
	p.vp.Height = height
	if p.hasThing {
		p.vp.SetContent(p.render())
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
// position.
func (p *DetailPanel) SetData(data detailData) {
	changed := data.thing.ID != p.curID
	p.data = data
	p.hasThing = true
	p.curID = data.thing.ID
	p.vp.SetContent(p.render())
	if changed {
		p.vp.GotoTop()
	}
}

// Clear empties the panel.
func (p *DetailPanel) Clear() {
	p.data = detailData{}
	p.hasThing = false
	p.curID = ""
	p.vp.SetContent("")
	p.vp.GotoTop()
}

// Update forwards scroll keys to the viewport. The parent routes input here only
// when it isn't consumed by the tree or app-level bindings.
func (p DetailPanel) Update(msg tea.Msg) (DetailPanel, tea.Cmd) {
	var cmd tea.Cmd
	p.vp, cmd = p.vp.Update(msg)
	return p, cmd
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

// render assembles the full pane content as a single string for the viewport.
// Order matches the spec: headline (outcome + title + id), state block, body,
// inherited context, edges, comment thread.
func (p DetailPanel) render() string {
	t := p.data.thing
	w := p.contentWidth()
	// One Glamour renderer for the whole pass — every markdown block (body,
	// comments, inherited bodies) shares the same width, so building it once
	// avoids reconstructing a TermRenderer per block. A nil renderer (build
	// error) makes md fall back to raw text.
	md, _ := NewMarkdownRenderer(w)

	var sections []string
	sections = append(sections, p.renderHeadline(t, w))
	sections = append(sections, p.renderState(t))
	sections = append(sections, p.renderBodySection(t.Body, md))
	if s := p.renderInherits(md); s != "" {
		sections = append(sections, s)
	}
	if s := p.renderEdges(t); s != "" {
		sections = append(sections, s)
	}
	sections = append(sections, p.renderComments(md))

	sep := "\n" + p.styles.Separator.Render(strings.Repeat("─", w)) + "\n\n"
	return strings.Join(sections, sep)
}

// renderHeadline puts the outcome up top as the prominent answer to "what are my
// tokens buying," with the title and full ID beneath it. Falls back to the title
// as the headline when no outcome is declared.
func (p DetailPanel) renderHeadline(t db.Thing, w int) string {
	var b strings.Builder
	if strings.TrimSpace(t.Outcome) != "" {
		b.WriteString(p.styles.Dim.Render("OUTCOME"))
		b.WriteByte('\n')
		b.WriteString(p.styles.Title.Render(wrap(t.Outcome, w)))
		b.WriteString("\n\n")
		b.WriteString(t.Title)
	} else {
		b.WriteString(p.styles.Title.Render(t.Title))
	}
	b.WriteByte('\n')
	b.WriteString(p.styles.ID.Render(t.ID))
	return b.String()
}

// renderState is the colored at-a-glance line: status + effective_status, then
// priority/area, then the plan progress rollup, then the conditions block.
func (p DetailPanel) renderState(t db.Thing) string {
	var b strings.Builder

	parts := []string{"status: " + p.styles.Status(t.Status).Render(t.Status)}
	if t.EffectiveStatus != "" && t.EffectiveStatus != t.Status {
		parts = append(parts, "effective: "+p.styles.Status(t.EffectiveStatus).Render(t.EffectiveStatus))
	}
	if pri := propString(t, "priority"); pri != "" {
		parts = append(parts, "priority: "+p.styles.Priority(pri).Render(pri))
	}
	if area := propString(t, "area"); area != "" {
		parts = append(parts, "area: "+area)
	}
	if p.data.hasChildren {
		parts = append(parts, "progress: "+progressRollup(p.data.doneDesc, p.data.totalDesc))
	}
	b.WriteString(strings.Join(parts, p.styles.Dim.Render("  ·  ")))

	if strings.TrimSpace(t.Conditions) != "" {
		b.WriteString("\n\n")
		b.WriteString(p.styles.Dim.Render("CONDITIONS"))
		b.WriteByte('\n')
		b.WriteString(wrap(t.Conditions, p.contentWidth()))
	}
	return b.String()
}

func (p DetailPanel) renderBodySection(body string, md *glamour.TermRenderer) string {
	if strings.TrimSpace(body) == "" {
		return p.styles.Dim.Render("(no body)")
	}
	return strings.TrimRight(renderMarkdown(md, body), "\n")
}

// renderMarkdown renders s with the shared renderer, returning the raw input
// when the renderer is nil or errors so content is never dropped.
func renderMarkdown(md *glamour.TermRenderer, s string) string {
	if md == nil {
		return s
	}
	out, err := md.Render(s)
	if err != nil {
		return s
	}
	return out
}

func (p DetailPanel) renderEdges(t db.Thing) string {
	if t.Edges == nil {
		return ""
	}
	var b strings.Builder
	b.WriteString(p.styles.Title.Render("Edges"))
	any := false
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
				fmt.Fprintf(&b, "\n  %s %s %s (%s)", typ, arrow, r.Title, shortID(r.ID))
				any = true
			}
		}
	}
	writeGroup("→", t.Edges.Outgoing)
	writeGroup("←", t.Edges.Incoming)
	if !any {
		return ""
	}
	return b.String()
}

// renderInherits shows inherited context with provenance: ancestor plan BODIES
// (the framing a leaf inherits) and comments pinned to ancestors. Each entry is
// labeled with its source thing's title and full ID so the provenance is plain.
func (p DetailPanel) renderInherits(md *glamour.TermRenderer) string {
	if len(p.data.inherited) == 0 {
		return ""
	}
	var b strings.Builder
	b.WriteString(p.styles.Title.Render("Inherited context"))
	for _, e := range p.data.inherited {
		b.WriteString("\n\n")
		if e.Kind == "comment" {
			b.WriteString(p.styles.Dim.Render(fmt.Sprintf("comment on %s (%s)%s", e.Title, shortID(e.ID), provenanceSuffix(e.CreatedBy, e.Session, e.CreatedAt))))
		} else {
			b.WriteString(p.styles.Dim.Render(fmt.Sprintf("from %s (%s)", e.Title, shortID(e.ID))))
		}
		if strings.TrimSpace(e.Body) != "" {
			b.WriteByte('\n')
			b.WriteString(strings.TrimRight(renderMarkdown(md, e.Body), "\n"))
		}
	}
	return b.String()
}

// renderComments is the social-feed thread: each comment with author / session /
// time, then its rendered body. This is the agent's narration channel and the
// main event for "watch agents."
func (p DetailPanel) renderComments(md *glamour.TermRenderer) string {
	var b strings.Builder
	b.WriteString(p.styles.Title.Render(fmt.Sprintf("Comments (%d)", len(p.data.comments))))
	if len(p.data.comments) == 0 {
		b.WriteByte('\n')
		b.WriteString(p.styles.Dim.Render("(no comments yet)"))
		return b.String()
	}
	for _, c := range p.data.comments {
		b.WriteString("\n\n")
		b.WriteString(p.styles.Dim.Render(commentByline(c.CreatedBy, c.Session, c.CreatedAt)))
		if strings.TrimSpace(c.Body) != "" {
			b.WriteByte('\n')
			b.WriteString(strings.TrimRight(renderMarkdown(md, c.Body), "\n"))
		}
	}
	return b.String()
}

// bylineParts collects the non-empty author / session / time fields in feed
// order. Both the comment-thread byline and the ancestor-comment provenance
// suffix build on this so their formatting can't drift apart.
func bylineParts(author, session, createdAt string) []string {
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
func commentByline(author, session, createdAt string) string {
	parts := bylineParts(author, session, createdAt)
	if author == "" {
		parts = append([]string{"unknown"}, parts...)
	}
	return strings.Join(parts, " · ")
}

// provenanceSuffix appends "— author · session · time" to an ancestor comment's
// label, omitting empty fields. Returns "" when nothing is known.
func provenanceSuffix(author, session, createdAt string) string {
	parts := bylineParts(author, session, createdAt)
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

func shortID(id string) string {
	if len(id) > 10 {
		return id[:10]
	}
	return id
}
