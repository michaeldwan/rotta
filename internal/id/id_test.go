package id

import (
	"regexp"
	"strings"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// format is the canonical id shape: 16 lowercase Crockford base32 chars
// (0-9, a-z minus i/l/o/u).
var format = regexp.MustCompile(`^[0-9a-hjkmnp-tv-z]{16}$`)

func TestNew(t *testing.T) {
	id := New()
	assert.Len(t, id, 16, "len(New()) = %d, want 16", len(id))
	assert.Equal(t, strings.ToLower(id), id, "New() = %q, want lowercase", id)
	assert.Regexp(t, format, id, "New() = %q, want Crockford base32", id)
}

func TestNewUnique(t *testing.T) {
	seen := make(map[string]struct{}, 1000)
	for range 1000 {
		id := New()
		require.Regexp(t, format, id, "New() = %q, want Crockford base32", id)
		_, dup := seen[id]
		require.False(t, dup, "duplicate id %q", id)
		seen[id] = struct{}{}
	}
}

func TestRemap(t *testing.T) {
	const old = "01h2xcejqtf2nbrexx3vqjhp41"
	got := Remap(old)
	assert.Regexp(t, format, got, "Remap(%q) = %q, want Crockford base32", old, got)
	assert.Equal(t, got, Remap(old), "Remap is not deterministic")
	assert.NotEqual(t, Remap("a"), Remap("b"), "distinct inputs should remap apart")
}
