package repoenv

import (
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// TestGitRealFallbackCapturesStderr verifies the real-OS Git fallback surfaces
// git's stderr in the returned error rather than discarding it. The `-C` to a
// missing directory always fails on stderr.
func TestGitRealFallbackCapturesStderr(t *testing.T) {
	out, err := Env{}.Git("-C", "/nonexistent-repoenv-test-dir", "rev-parse")
	require.Error(t, err)
	assert.Empty(t, out)
	assert.Contains(t, err.Error(), "stderr:", "error should carry the stderr section")
	// git echoes the offending path in its stderr; assert on that rather than the
	// "fatal:" prefix, which a non-English locale could translate.
	assert.Contains(t, err.Error(), "nonexistent-repoenv-test-dir", "git's stderr text should be included")
}
