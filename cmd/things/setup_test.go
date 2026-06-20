package main

import (
	"os"
	"path/filepath"
	"slices"
	"strings"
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
		topic := strings.TrimPrefix(name, "things-")
		assert.True(t, topics[topic],
			"skill %q points at `things prime %s` but there is no such topic", name, topic)
	}
}

// TestCanonicalSkillsAreThinPointers couples canonicalSkills to the on-disk
// skills/ tree: exactly the shipped canonical + extra skills are present
// (journal is a repo-only skill and must NOT be here), each declares its own
// name and carries the `things prime <topic>` pointer as its only instruction —
// no procedure prose to rot.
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
		topic := strings.TrimPrefix(name, "things-")
		body, err := os.ReadFile(filepath.Join(skillsDir, name, "SKILL.md"))
		require.NoError(t, err, "skill %q is missing SKILL.md", name)
		text := string(body)

		assert.Contains(t, text, "name: "+name+"\n",
			"skill %q must declare its own name in frontmatter", name)
		assert.Contains(t, text, "things prime "+topic,
			"skill %q must point at its prime topic", name)

		// Thinness: the body must not reach for a different topic, which would
		// signal pasted procedure or a mis-wired pointer.
		for _, other := range topicOrder {
			if other == topic {
				continue
			}
			assert.NotContains(t, text, "things prime "+other,
				"skill %q references foreign topic %q — keep it a thin single pointer", name, other)
		}
	}
}

func TestRemoveStaleSkillSymlinks(t *testing.T) {
	skillsDir := t.TempDir()
	assetRoot := t.TempDir()
	assetSkills := filepath.Join(assetRoot, "skills")
	require.NoError(t, os.MkdirAll(assetSkills, 0o755))

	// A second asset root, modeling a prior run that linked from a different
	// location (repo checkout vs installed copy).
	otherRoot := t.TempDir()
	otherSkills := filepath.Join(otherRoot, "skills")
	require.NoError(t, os.MkdirAll(otherSkills, 0o755))

	allSkills := []string{"things-planning", "things-working"}

	// Valid symlink into assetRoot/skills.
	require.NoError(t, os.Symlink(
		filepath.Join(assetSkills, "things-planning"),
		filepath.Join(skillsDir, "things-planning")))

	// Stale symlink into assetRoot/skills (relative target exercises the
	// relative-path resolution branch).
	rel, err := filepath.Rel(skillsDir, filepath.Join(assetSkills, "planning"))
	require.NoError(t, err)
	require.NoError(t, os.Symlink(rel, filepath.Join(skillsDir, "planning")))

	// Stale symlink into the OTHER asset root — must still be cleaned.
	require.NoError(t, os.Symlink(
		filepath.Join(otherSkills, "working"),
		filepath.Join(skillsDir, "working")))

	// External symlink that should not be touched.
	require.NoError(t, os.Symlink(
		"/somewhere/else/tune-permissions",
		filepath.Join(skillsDir, "tune-permissions")))

	// Symlink into an asset root but OUTSIDE its skills/ subtree — the trailing
	// separator on the prefix must keep this one.
	require.NoError(t, os.Symlink(
		filepath.Join(assetRoot, "notskills", "x"),
		filepath.Join(skillsDir, "outside-skills")))

	// Symlink into a sibling dir whose name starts with "skills" — the exact
	// case the trailing separator defends. "skills-extra" must NOT match the
	// "skills/" prefix, so this link stays.
	require.NoError(t, os.Symlink(
		filepath.Join(assetRoot, "skills-extra", "x"),
		filepath.Join(skillsDir, "sibling-prefix")))

	// A real directory, and a real file named like a stale skill — the symlink
	// type guard (not the name check) must spare it.
	require.NoError(t, os.MkdirAll(filepath.Join(skillsDir, "local-skill"), 0o755))
	require.NoError(t, os.WriteFile(filepath.Join(skillsDir, "triage"), []byte("x"), 0o644))

	require.NoError(t, removeStaleSkillSymlinks(skillsDir, []string{assetRoot, otherRoot}, allSkills))

	_, err = os.Lstat(filepath.Join(skillsDir, "things-planning"))
	assert.NoError(t, err, "valid skill symlink should remain")
	_, err = os.Lstat(filepath.Join(skillsDir, "tune-permissions"))
	assert.NoError(t, err, "external symlink should remain")
	_, err = os.Lstat(filepath.Join(skillsDir, "outside-skills"))
	assert.NoError(t, err, "symlink outside the skills/ subtree should remain")
	_, err = os.Lstat(filepath.Join(skillsDir, "sibling-prefix"))
	assert.NoError(t, err, "symlink into a skills-prefixed sibling dir should remain")
	_, err = os.Lstat(filepath.Join(skillsDir, "local-skill"))
	assert.NoError(t, err, "real directory should remain")
	_, err = os.Lstat(filepath.Join(skillsDir, "triage"))
	assert.NoError(t, err, "real file named like a stale skill should remain")
	_, err = os.Lstat(filepath.Join(skillsDir, "planning"))
	assert.True(t, os.IsNotExist(err), "stale symlink planning should be removed")
	_, err = os.Lstat(filepath.Join(skillsDir, "working"))
	assert.True(t, os.IsNotExist(err), "stale symlink into other root should be removed")
}
