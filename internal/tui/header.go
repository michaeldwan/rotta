package tui

import (
	"strings"

	"github.com/charmbracelet/lipgloss"
)

// allProjectsScope is the scope label shown when the view is not filtered to a
// single project. view.Forest loads every project's things, so this is the
// honest default — the header must not claim a single-project scope the data
// doesn't reflect.
const allProjectsScope = "all projects"

// header renders the full-width top chrome: the project/scope on the left and
// the active filter state plus key hints filling the rest. It is the home for
// global, always-visible state, replacing the old bottom status bar.
//
// scopeLabel is the project the CLI would resolve from cwd/config/git remote;
// it's shown as context. The view itself is all projects (view.Forest is
// unscoped), so the scope segment always reads "all projects" — the project is
// labeled as where you are, not as a filter that's applied.
// finding reveals the filter input on the line (k9s-style); findView is its
// rendered text input. query is the committed find filter, shown as a persistent
// indicator while one is active and the input is blurred. Both share the single
// header line — the clip-hints-first logic below absorbs the overflow rather than
// growing to a second line.
func header(s Styles, k KeyMap, width int, scopeLabel string, showAll, finding bool, findView, query string) string {
	if width < 1 {
		width = 1
	}

	// Left holds the always-relevant state — project/scope and the active filter
	// — so it stays visible first. While finding, the input rides here too;
	// otherwise a committed query shows as a persistent indicator. Hints fill the
	// rest and are the first to clip on a narrow terminal.
	left := scopeSegment(s, scopeLabel) + "  ·  " + s.Dim.Render(filterState(showAll))
	if finding {
		left += "  ·  " + findView
	} else if query != "" {
		left += "  ·  " + s.Dim.Render("find: ") + s.HeaderScope.Render(sanitizeInline(query))
	}
	right := s.Dim.Render(keyHints(k))

	gap := width - lipgloss.Width(left) - lipgloss.Width(right)
	var line string
	if gap >= 1 {
		line = left + strings.Repeat(" ", gap) + right
	} else {
		// Too narrow for both: lay them adjacent and let the whole line clip to
		// width below, so the left state survives and the hints truncate.
		line = left + "  " + right
	}
	// MaxWidth clips to one physical line; Width pads to the full terminal width
	// so the bar's background spans edge to edge.
	clipped := lipgloss.NewStyle().MaxWidth(width).Render(line)
	return s.Header.Width(width).Render(clipped)
}

// scopeSegment renders the left segment: the resolved project (when one
// resolves) as context, then the scope actually in view. When no project
// resolves, only the scope is shown.
func scopeSegment(s Styles, scopeLabel string) string {
	scope := "scope: " + s.HeaderScope.Render(allProjectsScope)
	if scopeLabel == "" {
		return scope
	}
	return "project: " + s.HeaderScope.Render(sanitizeInline(scopeLabel)) + "  ·  " + scope
}

// filterState describes the active default filter in plain terms, flipping with
// the show-all toggle.
func filterState(showAll bool) string {
	if showAll {
		return "showing: all"
	}
	return "showing: active+planned · hidden: done/canceled"
}

// keyHints joins the keymap's short-help bindings into a single hint string, so
// the header tracks the real bindings instead of a hardcoded copy that drifts.
func keyHints(k KeyMap) string {
	var parts []string
	for _, b := range k.ShortHelp() {
		h := b.Help()
		if h.Key == "" {
			continue
		}
		parts = append(parts, h.Key+" "+h.Desc)
	}
	return strings.Join(parts, "  ")
}
