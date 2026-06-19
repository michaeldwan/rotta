package main

import (
	"os"
	"path/filepath"
	"slices"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// repoRoot walks up from the test's working directory to the module root (the
// directory holding go.mod), so the canonical skills/ tree can be located
// regardless of where `go test` is invoked.
func repoRoot(t *testing.T) string {
	t.Helper()
	dir, err := os.Getwd()
	require.NoError(t, err)
	for {
		if _, err := os.Stat(filepath.Join(dir, "go.mod")); err == nil {
			return dir
		}
		parent := filepath.Dir(dir)
		require.NotEqual(t, parent, dir, "go.mod not found walking up from test dir")
		dir = parent
	}
}

// TestCanonicalSkillsHaveTopics guards against shipping a discovery skill whose
// `things prime <name>` pointer hits a dead topic — the failure mode that
// motivated wiring seq 2 behind the prime-topics work (01ktz50qfy). Every
// shipped skill name must be a real prime topic.
func TestCanonicalSkillsHaveTopics(t *testing.T) {
	topics := make(map[string]bool, len(topicOrder))
	for _, topic := range topicOrder {
		topics[topic] = true
	}
	for _, name := range canonicalSkills {
		assert.True(t, topics[name],
			"skill %q points at `things prime %s` but there is no such topic", name, name)
	}
}

// TestCanonicalSkillsAreThinPointers couples canonicalSkills to the on-disk
// skills/ tree: exactly the four shipped skills are present (journal is a
// repo-only skill and must NOT be here), each declares its own name and carries
// the `things prime <name>` pointer as its only instruction — no procedure
// prose to rot.
func TestCanonicalSkillsAreThinPointers(t *testing.T) {
	skillsDir := filepath.Join(repoRoot(t), "skills")

	entries, err := os.ReadDir(skillsDir)
	require.NoError(t, err)
	var dirs []string
	for _, e := range entries {
		if e.IsDir() {
			dirs = append(dirs, e.Name())
		}
	}
	allSkills := slices.Concat(canonicalSkills, extraSkills)
	assert.ElementsMatch(t, allSkills, dirs,
		"skills/ must hold exactly the canonical + extra skills")

	for _, name := range canonicalSkills {
		body, err := os.ReadFile(filepath.Join(skillsDir, name, "SKILL.md"))
		require.NoError(t, err, "skill %q is missing SKILL.md", name)
		text := string(body)

		assert.Contains(t, text, "name: "+name+"\n",
			"skill %q must declare its own name in frontmatter", name)
		assert.Contains(t, text, "things prime "+name,
			"skill %q must point at its prime topic", name)

		// Thinness: the body must not reach for a different topic, which would
		// signal pasted procedure or a mis-wired pointer.
		for _, other := range topicOrder {
			if other == name {
				continue
			}
			assert.NotContains(t, text, "things prime "+other,
				"skill %q references foreign topic %q — keep it a thin single pointer", name, other)
		}
	}
}
