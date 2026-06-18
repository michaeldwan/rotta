package tui

import (
	"strings"

	"github.com/charmbracelet/bubbles/key"
	"github.com/charmbracelet/lipgloss"
)

// helpGroupsForFocus selects which FullHelp groups the overlay shows for the
// focused pane, by each group's own Scope tag.
func helpGroupsForFocus(k KeyMap, focus focusTarget) []HelpGroup {
	var groups []HelpGroup
	for _, g := range k.FullHelp() {
		if g.Scope.shownFor(focus) {
			groups = append(groups, g)
		}
	}
	return groups
}

// helpTitle labels the overlay by focused pane.
func helpTitle(focus focusTarget) string {
	if focus == focusDetail {
		return "Keys — detail"
	}
	return "Keys — tree"
}

// renderHelpOverlay builds the centered, bordered key-help modal for the
// focused pane, listing every binding in its scoped groups. It is laid over the
// body in View when showHelp is set.
func renderHelpOverlay(s Styles, k KeyMap, focus focusTarget, width, height int) string {
	var b strings.Builder
	b.WriteString(s.HelpGroupTitle.Render(helpTitle(focus)))
	b.WriteString("\n")
	for _, g := range helpGroupsForFocus(k, focus) {
		b.WriteString("\n")
		b.WriteString(s.HelpGroupTitle.Render(g.Title))
		b.WriteString("\n")
		for _, line := range helpRows(s, g.Bindings) {
			b.WriteString(line)
			b.WriteString("\n")
		}
	}
	b.WriteString("\n")
	b.WriteString(s.Dim.Render("? or esc to close"))

	box := s.HelpOverlay.Render(b.String())
	return lipgloss.Place(width, height, lipgloss.Center, lipgloss.Center, box)
}

// helpRows formats each binding as a key/description pair, padding the key
// column so the descriptions align.
func helpRows(s Styles, bindings []key.Binding) []string {
	var keyW int
	for _, bnd := range bindings {
		if w := lipgloss.Width(bnd.Help().Key); w > keyW {
			keyW = w
		}
	}
	keyStyle := s.HeaderScope.Width(keyW)
	var rows []string
	for _, bnd := range bindings {
		h := bnd.Help()
		if h.Key == "" {
			continue
		}
		rows = append(rows, keyStyle.Render(h.Key)+"  "+s.Dim.Render(h.Desc))
	}
	return rows
}
