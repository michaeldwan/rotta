package devhelpers

import (
	"testing"

	"github.com/stretchr/testify/assert"
)

// TestIsReleaseDefaultsFalse pins the fail-safe default: an untagged build
// (which is what `go test` is, absent -tags release) must see IsRelease as
// false. The `-tags release` side is exercised by go build in CI/validation,
// not here — a single test binary can only be compiled with one tag set.
func TestIsReleaseDefaultsFalse(t *testing.T) {
	assert.False(t, IsRelease)
}
