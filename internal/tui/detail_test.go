package tui

import (
	"strings"
	"testing"

	"github.com/michaeldwan/things/internal/db"
)

func TestDetailEmptyShowsPlaceholder(t *testing.T) {
	p := NewDetailPanel(DefaultStyles())
	p.SetSize(80, 20)
	out := p.View()
	if !strings.Contains(out, "no selection") {
		t.Errorf("empty view = %q", out)
	}
}

func TestDetailRendersTitleAndBody(t *testing.T) {
	p := NewDetailPanel(DefaultStyles())
	p.SetSize(80, 50)
	p.SetData(db.Thing{
		ID:     "abc123",
		Title:  "My ticket",
		Status: "open",
		Body:   "Some **markdown** body.",
	}, nil, func(string) string { return "" })
	out := p.View()
	if !strings.Contains(out, "My ticket") {
		t.Errorf("title missing: %q", out)
	}
	if !strings.Contains(out, "abc123") {
		t.Errorf("id missing: %q", out)
	}
	if !strings.Contains(out, "markdown") {
		t.Errorf("body missing: %q", out)
	}
}

func TestDetailRendersInherits(t *testing.T) {
	p := NewDetailPanel(DefaultStyles())
	p.SetSize(80, 80)
	plan := db.Thing{ID: "plan-id-xx", Title: "Plan: TUI"}
	p.SetData(db.Thing{ID: "child", Title: "Subtask", Status: "open", Body: "x"},
		[]db.Thing{plan},
		func(string) string { return "" })
	out := p.View()
	if !strings.Contains(out, "Inherits from") {
		t.Errorf("inherits header missing: %q", out)
	}
	if !strings.Contains(out, "Plan: TUI") {
		t.Errorf("plan title missing: %q", out)
	}
}

func TestDetailRendersEdges(t *testing.T) {
	p := NewDetailPanel(DefaultStyles())
	p.SetSize(80, 80)
	thing := db.Thing{
		ID: "t", Title: "T", Status: "open", Body: "x",
		Edges: &db.EdgesByDirection{
			Outgoing: map[string][]string{"blocks": {"target-id-1"}},
		},
	}
	p.SetData(thing, nil, func(id string) string {
		if id == "target-id-1" {
			return "Blocked Thing"
		}
		return ""
	})
	out := p.View()
	if !strings.Contains(out, "Edges") {
		t.Errorf("edges header missing: %q", out)
	}
	if !strings.Contains(out, "Blocked Thing") {
		t.Errorf("edge target title missing: %q", out)
	}
}

func TestDetailTruncatesAtHeight(t *testing.T) {
	p := NewDetailPanel(DefaultStyles())
	p.SetSize(80, 6)
	long := strings.Repeat("line of body content\n", 50)
	p.SetData(db.Thing{ID: "x", Title: "T", Status: "open", Body: long}, nil, nil)
	out := p.View()
	if !strings.Contains(out, "truncated") {
		t.Errorf("expected truncation indicator: %q", out)
	}
	if strings.Count(out, "\n") > 6 {
		t.Errorf("output has %d newlines, exceeds height", strings.Count(out, "\n"))
	}
}
