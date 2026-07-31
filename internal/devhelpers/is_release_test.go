//go:build release

package devhelpers

import (
	"testing"

	"github.com/stretchr/testify/assert"
)

func TestIsReleaseTaggedTrue(t *testing.T) {
	assert.True(t, IsRelease)
}
