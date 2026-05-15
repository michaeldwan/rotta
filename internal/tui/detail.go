package tui

import (
	"fmt"
	"strings"

	"github.com/charmbracelet/lipgloss"

	"github.com/michaeldwan/things/internal/db"
)

// DetailPanel renders the currently selected thing. It is stateless aside
// from inputs set by the parent model: thing, ancestor plans, a title-lookup
// closure for edge targets, and dimensions.
type DetailPanel struct {
	thing       db.Thing
	hasThing    bool
	plans       []db.Thing
	titleLookup func(id string) string
	width       int
	height      int
	styles      Styles
}

func NewDetailPanel(styles Styles) DetailPanel {
	return DetailPanel{styles: styles}
}

func (p *DetailPanel) SetSize(width, height int) {
	p.width = width
	p.height = height
}

// SetData replaces the rendered content. titleLookup resolves edge target
// IDs to their human-readable titles (typically backed by the cached forest).
func (p *DetailPanel) SetData(thing db.Thing, plans []db.Thing, titleLookup func(string) string) {
	p.thing = thing
	p.hasThing = true
	p.plans = plans
	p.titleLookup = titleLookup
}

// Clear empties the panel.
func (p *DetailPanel) Clear() {
	p.thing = db.Thing{}
	p.hasThing = false
	p.plans = nil
}

func (p DetailPanel) View() string {
	if !p.hasThing {
		return p.styles.Dim.Render("(no selection)")
	}
	t := p.thing
	bodyWidth := p.width
	if bodyWidth < 1 {
		bodyWidth = 80
	}

	var b strings.Builder
	b.WriteString(p.styles.Title.Render(t.Title))
	b.WriteByte('\n')
	b.WriteString(p.styles.ID.Render(t.ID))
	b.WriteByte('\n')
	b.WriteString(p.propertiesLine(t))
	b.WriteString("\n\n")
	b.WriteString(p.styles.Separator.Render(strings.Repeat("─", bodyWidth)))
	b.WriteByte('\n')
	b.WriteString(p.renderBody(t.Body, bodyWidth))

	if edges := p.renderEdges(t); edges != "" {
		b.WriteString("\n\n")
		b.WriteString(edges)
	}
	if inherits := p.renderInherits(); inherits != "" {
		b.WriteString("\n\n")
		b.WriteString(inherits)
	}

	full := b.String()
	return p.clipHeight(full)
}

func (p DetailPanel) propertiesLine(t db.Thing) string {
	parts := []string{"status: " + p.styles.Status(t.Status).Render(t.Status)}
	if pri := propString(t, "priority"); pri != "" {
		parts = append(parts, "priority: "+p.styles.Priority(pri).Render(pri))
	}
	if typ := propString(t, "type"); typ != "" {
		parts = append(parts, "type: "+typ)
	}
	return p.styles.Dim.Render(strings.Join(parts, "  "))
}

func (p DetailPanel) renderBody(body string, width int) string {
	if strings.TrimSpace(body) == "" {
		return p.styles.Dim.Render("(no body)")
	}
	r, err := NewMarkdownRenderer(width)
	if err != nil {
		return body
	}
	out, err := r.Render(body)
	if err != nil {
		return body
	}
	return strings.TrimRight(out, "\n")
}

func (p DetailPanel) renderEdges(t db.Thing) string {
	if t.Edges == nil {
		return ""
	}
	var b strings.Builder
	b.WriteString(p.styles.Title.Render("Edges"))
	any := false
	for typ, ids := range t.Edges.Outgoing {
		for _, id := range ids {
			b.WriteString(fmt.Sprintf("\n  %s → %s (%s)", typ, p.lookupTitle(id), shortID(id)))
			any = true
		}
	}
	for typ, ids := range t.Edges.Incoming {
		for _, id := range ids {
			b.WriteString(fmt.Sprintf("\n  %s ← %s (%s)", typ, p.lookupTitle(id), shortID(id)))
			any = true
		}
	}
	if !any {
		return ""
	}
	return b.String()
}

func (p DetailPanel) renderInherits() string {
	if len(p.plans) == 0 {
		return ""
	}
	var b strings.Builder
	b.WriteString(p.styles.Title.Render("Inherits from"))
	for _, pl := range p.plans {
		b.WriteString(fmt.Sprintf("\n  %s (%s)", pl.Title, shortID(pl.ID)))
	}
	return b.String()
}

func (p DetailPanel) lookupTitle(id string) string {
	if p.titleLookup == nil {
		return ""
	}
	return p.titleLookup(id)
}

func shortID(id string) string {
	if len(id) > 10 {
		return id[:10]
	}
	return id
}

// clipHeight truncates the rendered detail to p.height lines, appending a
// dim ellipsis line when content was cut.
func (p DetailPanel) clipHeight(content string) string {
	if p.height < 1 {
		return content
	}
	lines := strings.Split(content, "\n")
	if len(lines) <= p.height {
		return content
	}
	lines = lines[:p.height-1]
	lines = append(lines, p.styles.Dim.Render("… (truncated)"))
	return lipgloss.NewStyle().MaxWidth(p.width).Render(strings.Join(lines, "\n"))
}
