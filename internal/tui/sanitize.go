package tui

import (
	"strings"
	"unicode"
)

// The TUI is the one surface that writes stored strings straight to a terminal:
// the CLI emits JSON (which escapes control chars), but the tree and detail
// panes render raw titles, bodies, and facets. Those strings reach the pane
// unsanitized from sync merges, rows written before any validation existed, and
// fields the write path doesn't guard — so the defense lives here, at the render
// boundary, where it covers every source at once. C0 controls (except the
// layout chars), DEL, and C1 controls are dropped so content can't drive the
// terminal through ANSI/OSC escape sequences. Sanitize raw values *before*
// lipgloss styling — styled strings carry legitimate ANSI that stripping would
// destroy.

// sanitizeMultiline drops control characters but keeps tab/newline/CR, for text
// rendered across multiple lines (markdown bodies, wrapped outcome/conditions).
func sanitizeMultiline(s string) string {
	return strings.Map(dropControlKeepLayout, s)
}

// sanitizeInline drops control characters and folds tab/newline/CR to a space,
// for single-line fields (titles, facets, bylines) where a stray newline would
// split a row and break the tree's one-line-per-row invariant.
func sanitizeInline(s string) string {
	return strings.Map(func(r rune) rune {
		switch r {
		case '\t', '\n', '\r':
			return ' '
		}
		return dropControl(r)
	}, s)
}

func dropControlKeepLayout(r rune) rune {
	switch r {
	case '\t', '\n', '\r':
		return r
	}
	return dropControl(r)
}

func dropControl(r rune) rune {
	if unicode.IsControl(r) {
		return -1
	}
	return r
}
