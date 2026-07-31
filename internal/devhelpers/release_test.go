//go:build !release

package devhelpers

import (
	"testing"

	"github.com/stretchr/testify/assert"
)

// TestIsReleaseDefaultsFalse pins the fail-safe default: an untagged build
// must see IsRelease as false.
func TestIsReleaseDefaultsFalse(t *testing.T) {
	assert.False(t, IsRelease)
}
