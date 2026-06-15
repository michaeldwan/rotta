package tui

import (
	"github.com/charmbracelet/glamour"
	"github.com/charmbracelet/lipgloss"
)

// Styles is the central palette and component-style registry for the TUI.
// Holding these on a value (rather than as package-level vars) keeps tests
// hermetic and leaves room for future themes.
type Styles struct {
	// Panel chrome.
	PanelBorder lipgloss.Style
	Separator   lipgloss.Style

	// Row presentation.
	SelectedRow lipgloss.Style
	Title       lipgloss.Style
	Dim         lipgloss.Style
	ID          lipgloss.Style

	// Status icon colors keyed by status string ("observed", "planned",
	// "active", "submitted", "done", "canceled"). Use Status(s) to look up
	// safely.
	statusByName map[string]lipgloss.Style

	// Priority colors keyed by priority string ("critical", "high", "medium",
	// "low"). Use Priority(p) to look up safely.
	priorityByName map[string]lipgloss.Style
}

// DefaultStyles returns the default dark-on-terminal palette.
func DefaultStyles() Styles {
	dim := lipgloss.NewStyle().Faint(true)
	return Styles{
		PanelBorder: lipgloss.NewStyle().
			Border(lipgloss.RoundedBorder()).
			BorderForeground(lipgloss.AdaptiveColor{Light: "240", Dark: "238"}),
		Separator: dim,

		SelectedRow: lipgloss.NewStyle().Reverse(true).Bold(true),
		Title:       lipgloss.NewStyle().Bold(true),
		Dim:         dim,
		ID:          dim,

		statusByName: map[string]lipgloss.Style{
			"observed":  lipgloss.NewStyle().Faint(true),                      // dim — captured, no commitment
			"planned":   lipgloss.NewStyle(),                                  // default
			"active":    lipgloss.NewStyle().Foreground(lipgloss.Color("10")), // green
			"submitted": lipgloss.NewStyle().Foreground(lipgloss.Color("14")), // cyan — awaiting confirmation
			"done":      lipgloss.NewStyle().Foreground(lipgloss.Color("8")),  // dim green
			"canceled":  lipgloss.NewStyle().Foreground(lipgloss.Color("9")).Faint(true),
		},
		priorityByName: map[string]lipgloss.Style{
			"critical": lipgloss.NewStyle().Foreground(lipgloss.Color("9")),  // red
			"high":     lipgloss.NewStyle().Foreground(lipgloss.Color("11")), // yellow
			"medium":   lipgloss.NewStyle(),                                  // default
			"low":      lipgloss.NewStyle().Faint(true),                      // dim
		},
	}
}

// Status returns the style for a status name, or an unstyled default if
// unknown (forward-compatible if statuses are added).
func (s Styles) Status(name string) lipgloss.Style {
	if st, ok := s.statusByName[name]; ok {
		return st
	}
	return lipgloss.NewStyle()
}

// Priority returns the style for a priority name, or an unstyled default.
func (s Styles) Priority(name string) lipgloss.Style {
	if st, ok := s.priorityByName[name]; ok {
		return st
	}
	return lipgloss.NewStyle()
}

// StatusIcon returns the single-character glyph for a status. Unknown statuses
// render as a placeholder; valid set today is
// observed/planned/active/submitted/done/canceled.
func StatusIcon(name string) string {
	switch name {
	case "active":
		return "●"
	case "observed":
		return "·"
	case "planned":
		return "○"
	case "submitted":
		return "◐"
	case "done":
		return "✓"
	case "canceled":
		return "✗"
	}
	return "·"
}

// NewMarkdownRenderer builds a Glamour renderer constrained to the given
// width. Width must be > 0. The dark style is used by default; theming can
// route through here later.
func NewMarkdownRenderer(width int) (*glamour.TermRenderer, error) {
	if width < 1 {
		width = 80
	}
	return glamour.NewTermRenderer(
		glamour.WithStandardStyle("dark"),
		glamour.WithWordWrap(width),
	)
}
