package prime

import (
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// TestSkillNamesMatchesManifest pins SkillNames against an independent
// literal so it can't silently drift from manifest.json.
func TestSkillNamesMatchesManifest(t *testing.T) {
	got, err := SkillNames()
	require.NoError(t, err)
	assert.ElementsMatch(t, []string{
		"planning", "triage", "execute",
	}, got)
}

// TestRetiredSkillNamesPinnedLiteral freezes RetiredSkillNames the same way;
// it only catches an accidental edit, not a future manifest removal that
// forgot to add its name here.
func TestRetiredSkillNamesPinnedLiteral(t *testing.T) {
	assert.ElementsMatch(t, []string{"start-project"}, RetiredSkillNames)
}

// TestLiveAndRetiredSkillsDisjoint guards the setup cleanup: a name in both
// sets would be installed by the copy loop and then immediately deleted by
// removeRetiredSkills. Re-adding a retired name to the manifest must drop it
// from RetiredSkillNames in the same change.
func TestLiveAndRetiredSkillsDisjoint(t *testing.T) {
	live, err := SkillNames()
	require.NoError(t, err)
	for _, retired := range RetiredSkillNames {
		assert.NotContains(t, live, retired,
			"skill %q is both live and retired — setup would install then delete it", retired)
	}
}
