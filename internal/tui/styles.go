package tui

import (
	"github.com/charmbracelet/glamour"
	"github.com/charmbracelet/lipgloss"

	"github.com/michaeldwan/things/internal/db"
)

// Styles is the central palette and component-style registry for the TUI.
// Holding these on a value (rather than as package-level vars) keeps tests
// hermetic and leaves room for future themes.
type Styles struct {
	// Panel chrome.
	PanelBorder lipgloss.Style
	Separator   lipgloss.Style

	// Header is the full-width top bar: project/scope on the left, filter state
	// and key hints filling the rest. Reversed so it reads as chrome distinct
	// from the panes below it.
	Header      lipgloss.Style
	HeaderScope lipgloss.Style

	// PaneTitle / PaneTitleFocused label each pane (TREE / DETAIL) on a one-line
	// bar. The focused pane's title gets an accent the unfocused one lacks, so the
	// active pane is visually distinct without any border that would shift the
	// column math or clip the viewport.
	PaneTitle        lipgloss.Style
	PaneTitleFocused lipgloss.Style

	// Row presentation.
	SelectedRow lipgloss.Style
	Title       lipgloss.Style
	// Ornament is the accent-blue bold badge for a lifecycle comment's
	// {from} → {to} status transition (see renderComments).
	Ornament lipgloss.Style
	Dim      lipgloss.Style
	ID       lipgloss.Style

	// EdgeFocused highlights the structured-edge row the detail pane's up/down
	// motion has landed on, so the dive target is visually distinct from the
	// other (non-focusable) rows.
	EdgeFocused lipgloss.Style

	// HelpOverlay frames the `?` key-help modal; HelpGroupTitle accents each
	// group heading within it.
	HelpOverlay    lipgloss.Style
	HelpGroupTitle lipgloss.Style

	// Status icon colors keyed by status string ("open", "done",
	// "canceled") and by derived frontier value. Use Status(s) to look up
	// safely.
	statusByName map[string]lipgloss.Style

	// Claimed styles the "claimed" marker — the db.Thing.Claimed signal that
	// rides alongside the frontier value (migration 032 split it out of the
	// frontier enum, so it is no longer a statusByName entry). Blue, matching the
	// web dashboard's --claimed badge, so a claimed row reads the same on both
	// surfaces.
	Claimed lipgloss.Style

	// Stale is the quiet marker for db.Thing.Stale. Its lowercase wording and dim
	// treatment distinguish stale work from a goal's prominent [STALE] flag.
	Stale lipgloss.Style

	// Priority colors keyed by the sign of the priority column: positive (more
	// important), zero (normal), negative (less). Use Priority(p) to look up.
	priorityHigh   lipgloss.Style
	priorityNormal lipgloss.Style
	priorityLow    lipgloss.Style
}

// DefaultStyles returns the default dark-on-terminal palette.
func DefaultStyles() Styles {
	dim := lipgloss.NewStyle().Faint(true)
	return Styles{
		PanelBorder: lipgloss.NewStyle().
			Border(lipgloss.RoundedBorder()).
			BorderForeground(lipgloss.AdaptiveColor{Light: "240", Dark: "238"}),
		Separator: dim,

		Header: lipgloss.NewStyle().
			Background(lipgloss.AdaptiveColor{Light: "252", Dark: "236"}).
			Foreground(lipgloss.AdaptiveColor{Light: "236", Dark: "252"}),
		HeaderScope: lipgloss.NewStyle().Bold(true),

		// Unfocused: dim label. Focused: accent foreground + bold so the active
		// pane reads at a glance.
		PaneTitle: lipgloss.NewStyle().Faint(true),
		PaneTitleFocused: lipgloss.NewStyle().
			Bold(true).
			Foreground(lipgloss.Color("12")), // blue — accent for the active pane

		SelectedRow: lipgloss.NewStyle().Reverse(true).Bold(true),
		Title:       lipgloss.NewStyle().Bold(true),
		// Ornament is the accent-blue bold used for a lifecycle comment's
		// {from} → {to} status badge — the same blue (12) the web surface gives
		// it, and deliberately prominent (never faint) so it reads above the dim
		// byline it sits over. Not the status palette, whose done/canceled hues
		// are dim/faint.
		Ornament:    lipgloss.NewStyle().Bold(true).Foreground(lipgloss.Color("12")),
		Dim:         dim,
		ID:          dim,
		EdgeFocused: lipgloss.NewStyle().Reverse(true),

		HelpOverlay: lipgloss.NewStyle().
			Border(lipgloss.RoundedBorder()).
			BorderForeground(lipgloss.Color("12")).
			Padding(0, 2),
		HelpGroupTitle: lipgloss.NewStyle().
			Bold(true).
			Foreground(lipgloss.Color("12")),

		statusByName: map[string]lipgloss.Style{
			// Raw statuses (also the frontier mirrors).
			string(db.StatusOpen):     lipgloss.NewStyle().Faint(true),                     // dim — captured, no commitment
			string(db.StatusDone):     lipgloss.NewStyle().Foreground(lipgloss.Color("8")), // dim green
			string(db.StatusCanceled): lipgloss.NewStyle().Foreground(lipgloss.Color("9")).Faint(true),
			// Derived frontier values. claimed is not among them — it's a
			// separate signal (db.Thing.Claimed), not rendered by this map.
			string(db.FrontierReady):      lipgloss.NewStyle().Foreground(lipgloss.Color("10")), // green — pickable
			string(db.FrontierBlocked):    lipgloss.NewStyle().Foreground(lipgloss.Color("9")),  // red — held open
			string(db.FrontierReviewable): lipgloss.NewStyle().Foreground(lipgloss.Color("11")), // yellow — awaiting a landing decision
		},
		// blue (12) — the claim signal, matching the web --claimed badge.
		Claimed:        lipgloss.NewStyle().Foreground(lipgloss.Color("12")),
		Stale:          dim,
		priorityHigh:   lipgloss.NewStyle().Foreground(lipgloss.Color("11")), // yellow — more important
		priorityNormal: lipgloss.NewStyle(),                                  // default
		priorityLow:    lipgloss.NewStyle().Faint(true),                      // dim — less important
	}
}

// freshnessRamp is the single-hue brightness ramp for the tree's leftmost
// freshness column, indexed by level 0..7: newest (level 7) is bright white,
// fading monotonically to a faint gray at the oldest (level 0) — glyph width and
// brightness together encode freshness. The values are xterm-256 grayscale codes
// (255 = near-white down to 240 = dim gray), one per block glyph ▏▎▍▌▋▊▉█.
var freshnessRamp = [freshnessLevels]lipgloss.Style{
	lipgloss.NewStyle().Foreground(lipgloss.Color("240")),
	lipgloss.NewStyle().Foreground(lipgloss.Color("242")),
	lipgloss.NewStyle().Foreground(lipgloss.Color("244")),
	lipgloss.NewStyle().Foreground(lipgloss.Color("246")),
	lipgloss.NewStyle().Foreground(lipgloss.Color("248")),
	lipgloss.NewStyle().Foreground(lipgloss.Color("250")),
	lipgloss.NewStyle().Foreground(lipgloss.Color("252")),
	lipgloss.NewStyle().Foreground(lipgloss.Color("255")),
}

// Freshness returns the brightness style for a freshness level 0..7 (oldest to
// newest). The level must be in range; freshnessLevel is the sole index origin
// and clamps there, so both this ramp and the parallel glyph array are always
// addressed in bounds.
func (s Styles) Freshness(level int) lipgloss.Style {
	return freshnessRamp[level]
}

// Status returns the style for a status name, or an unstyled default if
// unknown (forward-compatible if statuses are added).
func (s Styles) Status(name string) lipgloss.Style {
	if st, ok := s.statusByName[name]; ok {
		return st
	}
	return lipgloss.NewStyle()
}

// Priority returns the style for a priority value, colored by sign: positive
// (more important), zero (normal), negative (less important).
func (s Styles) Priority(value int) lipgloss.Style {
	switch {
	case value > 0:
		return s.priorityHigh
	case value < 0:
		return s.priorityLow
	default:
		return s.priorityNormal
	}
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
