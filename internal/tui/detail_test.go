package tui

import (
	"strings"
	"testing"

	"github.com/michaeldwan/things/internal/db"
	"github.com/stretchr/testify/assert"
)

func TestDetailEmptyShowsPlaceholder(t *testing.T) {
	p := NewDetailPanel(DefaultStyles())
	p.SetSize(80, 20)
	out := p.View()
	assert.Contains(t, out, "no selection", "empty view = %q", out)
}

func TestDetailRendersTitleAndBody(t *testing.T) {
	p := NewDetailPanel(DefaultStyles())
	p.SetSize(80, 50)
	p.SetData(db.Thing{
		ID:     "abc123",
		Title:  "My ticket",
		Status: "observed",
		Body:   "Some **markdown** body.",
	}, nil)
	out := p.View()
	assert.Contains(t, out, "My ticket", "title missing: %q", out)
	assert.Contains(t, out, "abc123", "id missing: %q", out)
	assert.Contains(t, out, "markdown", "body missing: %q", out)
}

func TestDetailRendersInherits(t *testing.T) {
	p := NewDetailPanel(DefaultStyles())
	p.SetSize(80, 80)
	plan := db.Thing{ID: "plan-id-xx", Title: "Plan: TUI"}
	p.SetData(db.Thing{ID: "child", Title: "Subtask", Status: "observed", Body: "x"},
		[]db.Thing{plan})
	out := p.View()
	assert.Contains(t, out, "Inherits from", "inherits header missing: %q", out)
	assert.Contains(t, out, "Plan: TUI", "plan title missing: %q", out)
}

func TestDetailRendersEdges(t *testing.T) {
	p := NewDetailPanel(DefaultStyles())
	p.SetSize(80, 80)
	thing := db.Thing{
		ID: "t", Title: "T", Status: "observed", Body: "x",
		Edges: &db.EdgesByDirection{
			Outgoing: map[string][]db.EdgeRef{"blocks": {{ID: "target-id-1", Title: "Blocked Thing", Status: "observed"}}},
		},
	}
	p.SetData(thing, nil)
	out := p.View()
	assert.Contains(t, out, "Edges", "edges header missing: %q", out)
	assert.Contains(t, out, "Blocked Thing", "edge target title missing: %q", out)
}

func TestDetailTruncatesAtHeight(t *testing.T) {
	p := NewDetailPanel(DefaultStyles())
	p.SetSize(80, 6)
	long := strings.Repeat("line of body content\n", 50)
	p.SetData(db.Thing{ID: "x", Title: "T", Status: "observed", Body: long}, nil)
	out := p.View()
	assert.Contains(t, out, "truncated", "expected truncation indicator: %q", out)
	assert.LessOrEqual(t, strings.Count(out, "\n"), 6, "output has %d newlines, exceeds height", strings.Count(out, "\n"))
}
