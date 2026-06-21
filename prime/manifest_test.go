package prime

import (
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// TestSkillNamesMatchesManifest pins the bare skill names SkillNames returns
// against an independent literal, not a re-parse of the same file. This is the F2
// guard: setup prunes retired opencode entries by these names, and they must
// derive from the manifest (not a separate hardcoded list in setup.go). Adding,
// removing, or renaming a manifest skill flips this assertion, which forces the
// literal — and so the documented prune set — to stay honest with the manifest.
func TestSkillNamesMatchesManifest(t *testing.T) {
	got, err := SkillNames()
	require.NoError(t, err)
	assert.ElementsMatch(t, []string{
		"planning", "working", "triage", "start-project", "execute",
	}, got)
}
