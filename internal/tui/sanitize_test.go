package tui

import (
	"strings"
	"testing"

	"github.com/stretchr/testify/assert"
)

func TestSanitizeInline(t *testing.T) {
	// An ANSI sequence (ESC + bytes) loses its ESC, so the terminal can't act on
	// it; the leftover printable bytes are harmless. Tabs/newlines/CRs fold to
	// spaces so the value stays on one line.
	got := sanitizeInline("a\x1b[31mred\nb\tc\r\nd")
	assert.NotContains(t, got, "\x1b", "ESC must be stripped")
	assert.NotContains(t, got, "\n", "newline must fold to space")
	assert.NotContains(t, got, "\t", "tab must fold to space")
	assert.NotContains(t, got, "\r", "CR must fold to space")
	assert.Equal(t, "a[31mred b c  d", got)
}

func TestSanitizeMultilineKeepsLayoutWhitespace(t *testing.T) {
	// Markdown bodies need tabs/newlines/CRs; only the dangerous controls go.
	got := sanitizeMultiline("line1\nline2\twith tab\x1b]0;title\x07")
	assert.NotContains(t, got, "\x1b", "ESC must be stripped")
	assert.NotContains(t, got, "\x07", "BEL must be stripped")
	assert.Equal(t, "line1\nline2\twith tab]0;title", got)
	assert.True(t, strings.Contains(got, "\n") && strings.Contains(got, "\t"),
		"newline and tab must survive for markdown")
}
