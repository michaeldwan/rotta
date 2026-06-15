package id

import (
	"strings"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestNew(t *testing.T) {
	id := New()
	require.NotEmpty(t, id, "New() returned empty string")
	assert.Equal(t, strings.ToLower(id), id, "New() = %q, want lowercase", id)
	assert.Len(t, id, 26, "len(New()) = %d, want 26", len(id))
}

func TestNewMonotonic(t *testing.T) {
	a := New()
	b := New()
	assert.Greater(t, b, a, "expected %q > %q (monotonically increasing)", b, a)
}

func TestParse(t *testing.T) {
	original := New()

	// Lowercase round-trips.
	parsed, err := Parse(original)
	require.NoError(t, err, "Parse(%q)", original)
	assert.Equal(t, original, parsed, "Parse(%q) = %q, want %q", original, parsed, original)

	// Uppercase round-trips to lowercase.
	parsed, err = Parse(strings.ToUpper(original))
	require.NoError(t, err, "Parse(%q)", strings.ToUpper(original))
	assert.Equal(t, original, parsed, "Parse(upper) = %q, want %q", parsed, original)
}

func TestParseInvalid(t *testing.T) {
	_, err := Parse("not-a-ulid")
	assert.Error(t, err, "Parse(invalid) should return error")
}
