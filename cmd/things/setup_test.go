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

// TestEnsureAssetsMaterializesEmbeddedTree drives ensureAssets into a temp
// destination and confirms the full dep-free asset tree comes out of the
// embedded FS — no repo checkout, no node_modules, no network. The presence of
// plugins/opencode/src/plugin.ts proves the opencode plugin ships by embed too.
func TestEnsureAssetsMaterializesEmbeddedTree(t *testing.T) {
	dest := t.TempDir()
	// Run twice: the second call exercises the RemoveAll-before-CopyFS refresh
	// path (os.CopyFS errors on pre-existing files), the contract the doc comment
	// promises on every `things setup`.
	require.NoError(t, ensureAssets(dest))
	require.NoError(t, ensureAssets(dest))

	for _, rel := range []string{
		"skills",
		filepath.Join(".claude-plugin", "marketplace.json"),
		filepath.Join("plugins", "claude-code"),
		filepath.Join("plugins", "opencode", "src", "plugin.ts"),
	} {
		_, err := os.Stat(filepath.Join(dest, rel))
		assert.NoError(t, err, "%s should be materialized from the embedded tree", rel)
	}

	// The discovery skills are staged into the claude-code plugin payload as real
	// files, not a symlink into the top-level skills/ — claude copies the plugin
	// into its cache, where an escaping symlink would dangle.
	stagedSkill := filepath.Join(dest, "plugins", "claude-code", "skills", "things-planning", "SKILL.md")
	info, err := os.Lstat(stagedSkill)
	require.NoError(t, err, "claude-code plugin skills should be staged")
	assert.Equal(t, os.FileMode(0), info.Mode()&os.ModeSymlink,
		"staged plugin skill must be a real file, not a symlink")
}

// TestInstallOpencodeCopiesRealFiles drives the opencode install helper into a
// temp root (the asset source itself materialized into a separate temp dir) and
// confirms the plugin and every shipped skill land as real files/dirs — no
// symlinks, no repo, no node_modules. This is the leaf's no-symlink contract.
func TestInstallOpencodeCopiesRealFiles(t *testing.T) {
	assetRoot := t.TempDir()
	require.NoError(t, ensureAssets(assetRoot))

	opencodeRoot := t.TempDir()
	require.NoError(t, installOpencode(opencodeRoot, assetRoot))

	pluginInfo, err := os.Lstat(filepath.Join(opencodeRoot, "plugins", "things.ts"))
	require.NoError(t, err, "plugin should be installed")
	assert.Equal(t, os.FileMode(0), pluginInfo.Mode()&os.ModeSymlink, "plugin must be a real file, not a symlink")
	assert.False(t, pluginInfo.IsDir(), "plugin should be a file")

	for _, name := range slices.Concat(canonicalSkills, extraSkills) {
		info, err := os.Lstat(filepath.Join(opencodeRoot, "skills", name))
		require.NoError(t, err, "skill %q should be installed", name)
		assert.Equal(t, os.FileMode(0), info.Mode()&os.ModeSymlink, "skill %q must be a real dir, not a symlink", name)
		assert.True(t, info.IsDir(), "skill %q should be a directory", name)
	}
}

// TestCopyFileReplacesSymlinkWithoutClobbering proves copyFile's load-bearing
// guard: when dst is a leftover symlink (the old opencode scheme), copyFile
// replaces the link with a real file and never writes through it to the link's
// target.
func TestCopyFileReplacesSymlinkWithoutClobbering(t *testing.T) {
	dir := t.TempDir()
	target := filepath.Join(dir, "target.txt")
	require.NoError(t, os.WriteFile(target, []byte("original"), 0o644))

	src := filepath.Join(dir, "src.txt")
	require.NoError(t, os.WriteFile(src, []byte("new content"), 0o644))

	dst := filepath.Join(dir, "dst.txt")
	require.NoError(t, os.Symlink(target, dst))

	require.NoError(t, copyFile(dst, src))

	info, err := os.Lstat(dst)
	require.NoError(t, err)
	assert.Equal(t, os.FileMode(0), info.Mode()&os.ModeSymlink, "dst must be a real file, not a symlink")
	got, err := os.ReadFile(dst)
	require.NoError(t, err)
	assert.Equal(t, "new content", string(got), "dst should hold src's content")

	orig, err := os.ReadFile(target)
	require.NoError(t, err)
	assert.Equal(t, "original", string(orig), "the former link target must not be clobbered")
}

// TestRemoveRetiredSkills covers the prune-by-retired-name behavior: a retired
// name is removed whether it's a leftover symlink (old scheme) or a copied dir
// (prior run), while unrelated user skills and current things-* skills survive.
func TestRemoveRetiredSkills(t *testing.T) {
	t.Run("retired name as leftover symlink is removed", func(t *testing.T) {
		dir := t.TempDir()
		require.NoError(t, os.Symlink("/old/repo/skills/planning", filepath.Join(dir, "planning")))
		require.NoError(t, removeRetiredSkills(dir))
		_, err := os.Lstat(filepath.Join(dir, "planning"))
		assert.True(t, os.IsNotExist(err), "retired-name symlink should be removed")
	})

	t.Run("retired name as copied dir is removed", func(t *testing.T) {
		dir := t.TempDir()
		require.NoError(t, os.MkdirAll(filepath.Join(dir, "planning", "nested"), 0o755))
		require.NoError(t, removeRetiredSkills(dir))
		_, err := os.Lstat(filepath.Join(dir, "planning"))
		assert.True(t, os.IsNotExist(err), "retired-name directory should be removed")
	})

	t.Run("user and current skills survive", func(t *testing.T) {
		dir := t.TempDir()
		require.NoError(t, os.MkdirAll(filepath.Join(dir, "my-skill"), 0o755))
		require.NoError(t, os.MkdirAll(filepath.Join(dir, "things-planning"), 0o755))
		require.NoError(t, removeRetiredSkills(dir))
		_, err := os.Lstat(filepath.Join(dir, "my-skill"))
		assert.NoError(t, err, "unrelated user skill should survive")
		_, err = os.Lstat(filepath.Join(dir, "things-planning"))
		assert.NoError(t, err, "current things-* skill should survive")
	})
}
