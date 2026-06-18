package tui

import (
	"strings"
	"testing"

	"github.com/charmbracelet/lipgloss"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// headerWidth is wide enough to hold the project/scope, filter state, and the
// full key-hint list without clipping, so substring assertions see every part.
const headerWidth = 220

func renderHeader(scopeLabel string, showAll bool) string {
	return header(DefaultStyles(), DefaultKeyMap(), headerWidth, scopeLabel, showAll, false, "", "")
}

func TestHeaderShowsResolvedProjectAndScope(t *testing.T) {
	got := stripANSI(renderHeader("github.com/michaeldwan/agent-tasks", false))
	assert.Contains(t, got, "project: github.com/michaeldwan/agent-tasks",
		"resolved project labeled as context")
	assert.Contains(t, got, "scope: all projects",
		"scope shown honestly as all projects, since LoadForest is unscoped")
}

func TestHeaderShowsScopeWhenNoProjectResolves(t *testing.T) {
	got := stripANSI(renderHeader("", false))
	assert.Contains(t, got, "scope: all projects")
	assert.NotContains(t, got, "project:",
		"no project label when none resolves")
}

func TestHeaderShowsKeyHintsFromKeymap(t *testing.T) {
	got := stripANSI(renderHeader("proj", false))
	// Hints come from the keymap's ShortHelp, so the header tracks real bindings.
	for _, b := range DefaultKeyMap().ShortHelp() {
		h := b.Help()
		assert.Contains(t, got, h.Key, "hint key %q present", h.Key)
	}
	assert.Contains(t, got, "find", "a recognizable hint description is present")
}

func TestHeaderFilterStateFlipsWithShowAll(t *testing.T) {
	def := stripANSI(renderHeader("proj", false))
	assert.Contains(t, def, "showing: active+planned")
	assert.Contains(t, def, "hidden: done/canceled")

	all := stripANSI(renderHeader("proj", true))
	assert.Contains(t, all, "showing: all")
	assert.NotContains(t, all, "hidden: done/canceled",
		"with show-all on, nothing is hidden")
}

func TestHeaderSpansWidth(t *testing.T) {
	got := renderHeader("github.com/michaeldwan/agent-tasks", false)
	require.NotEmpty(t, got)
	lines := strings.Split(got, "\n")
	require.Len(t, lines, 1, "header is exactly one line")
	assert.Equal(t, headerWidth, lipgloss.Width(lines[0]), "header spans the full width")
}

func TestHeaderTruncatesOnNarrowWidth(t *testing.T) {
	// Too narrow to hold both segments: it must stay one line and not panic or
	// overflow.
	got := header(DefaultStyles(), DefaultKeyMap(), 20, "github.com/michaeldwan/agent-tasks", false, false, "", "")
	lines := strings.Split(got, "\n")
	require.Len(t, lines, 1, "narrow header stays one line")
	assert.LessOrEqual(t, lipgloss.Width(lines[0]), 20, "narrow header does not overflow width")
}

func TestHeaderRevealsFilterInputWhileFinding(t *testing.T) {
	// While finding, the rendered input rides on the header line. It shares the
	// single line — the header must stay one line and not overflow.
	got := header(DefaultStyles(), DefaultKeyMap(), headerWidth, "proj", false, true, "/needl", "needl")
	lines := strings.Split(got, "\n")
	require.Len(t, lines, 1, "header with the filter input stays one line")
	assert.Equal(t, headerWidth, lipgloss.Width(lines[0]), "header still spans the full width")
	assert.Contains(t, stripANSI(got), "/needl", "the filter input is revealed on the header line")
}

func TestHeaderShowsPersistentFilterIndicator(t *testing.T) {
	// After a commit (not finding) with a query, the header shows a persistent
	// indicator so it's clear the list is filtered and by what.
	got := stripANSI(header(DefaultStyles(), DefaultKeyMap(), headerWidth, "proj", false, false, "/needle", "needle"))
	assert.Contains(t, got, "find: ", "persistent find indicator labels the active filter")
	assert.Contains(t, got, "needle", "indicator shows the committed query")
}

func TestHeaderNoFilterIndicatorWhenQueryEmpty(t *testing.T) {
	// No committed query and not finding: no find indicator at all.
	got := stripANSI(header(DefaultStyles(), DefaultKeyMap(), headerWidth, "proj", false, false, "", ""))
	assert.NotContains(t, got, "find: ", "no find indicator when nothing is filtered")
}
