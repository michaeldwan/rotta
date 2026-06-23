package main

import (
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// TestEnsureAssetsMaterializesEmbeddedTree drives ensureAssets into a temp
// destination and confirms the full dep-free asset tree comes out of the
// embedded FS — no repo checkout, no node_modules, no network. The presence of
// harness/opencode/src/plugin.ts proves the opencode plugin ships by embed too.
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
		filepath.Join("harness", "claude-code"),
		filepath.Join("harness", "opencode", "src", "plugin.ts"),
		filepath.Join("harness", "pi", "index.ts"),
		filepath.Join("harness", "pi", "package.json"),
	} {
		_, err := os.Stat(filepath.Join(dest, rel))
		assert.NoError(t, err, "%s should be materialized from the embedded tree", rel)
	}

	// The claude-code plugin ships BARE-named skills (execute/, not
	// things-execute/) — the plugin namespace supplies `things:`. The build step
	// staged the generated claude-code tree into the plugin payload; ensureAssets
	// copies it as real files (claude copies the plugin into its cache, where an
	// escaping symlink would dangle).
	pluginSkills := filepath.Join(dest, "harness", "claude-code", "skills")
	stagedSkill := filepath.Join(pluginSkills, "execute", "SKILL.md")
	info, err := os.Lstat(stagedSkill)
	require.NoError(t, err, "claude-code plugin must ship bare execute/")
	assert.Equal(t, os.FileMode(0), info.Mode()&os.ModeSymlink,
		"staged plugin skill must be a real file, not a symlink")
	body, err := os.ReadFile(stagedSkill)
	require.NoError(t, err)
	assert.Contains(t, string(body), "things prime executing --harness claude-code",
		"the claude-code pointer must carry --harness claude-code")
	_, err = os.Stat(filepath.Join(pluginSkills, "things-execute"))
	assert.True(t, os.IsNotExist(err), "claude-code must not ship a things- prefix")

	// The pi package ships dep-free: package.json + index.ts + the resolved
	// skills tree (real files from dist/skills/pi, NOT the harness/pi/skills
	// symlink). pi resolves its own SDK peer dep at load, so no node_modules —
	// mirrors opencode shipping only plugin.ts. setupPi installs this one
	// canonical dir with no repo checkout.
	piSkill := filepath.Join(dest, "harness", "pi", "skills", "things-execute", "SKILL.md")
	info, err = os.Lstat(piSkill)
	require.NoError(t, err, "pi package must ship things-execute/")
	assert.Equal(t, os.FileMode(0), info.Mode()&os.ModeSymlink,
		"staged pi skill must be a real file, not a symlink")
	body, err = os.ReadFile(piSkill)
	require.NoError(t, err)
	assert.Contains(t, string(body), "things prime executing --harness pi",
		"the pi pointer must carry --harness pi")

	// Only package.json + index.ts + skills/ are embedded under harness/pi —
	// tsconfig.json and package-lock.json are intentionally excluded (neither is
	// needed at load; mirrors opencode shipping only plugin.ts).
	for _, extra := range []string{
		filepath.Join("harness", "pi", "tsconfig.json"),
		filepath.Join("harness", "pi", "package-lock.json"),
		filepath.Join("harness", "pi", "node_modules"),
	} {
		_, err = os.Stat(filepath.Join(dest, extra))
		assert.True(t, os.IsNotExist(err), "%s must not be embedded", extra)
	}
}

// TestEnsureAssetsPrunesStaleClaudeSkill proves the bare-name flip leaves no old
// prefixed skill behind: seed a stale things-execute/ into the plugin payload,
// re-run ensureAssets, and confirm the wholesale payload replacement (RemoveAll +
// CopyFS) drops it. No dedicated prune entry is needed for claude-code.
func TestEnsureAssetsPrunesStaleClaudeSkill(t *testing.T) {
	dest := t.TempDir()
	require.NoError(t, ensureAssets(dest))

	stale := filepath.Join(dest, "harness", "claude-code", "skills", "things-execute")
	require.NoError(t, os.MkdirAll(stale, 0o755))
	require.NoError(t, os.WriteFile(filepath.Join(stale, "SKILL.md"), []byte("stale"), 0o644))

	require.NoError(t, ensureAssets(dest))

	_, err := os.Stat(stale)
	assert.True(t, os.IsNotExist(err), "a stale things-execute must not survive a reinstall")
	assert.DirExists(t, filepath.Join(dest, "harness", "claude-code", "skills", "execute"),
		"the bare execute/ must be present after reinstall")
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

	skillsDir := filepath.Join(opencodeRoot, "skills")
	entries, err := os.ReadDir(skillsDir)
	require.NoError(t, err)
	require.NotEmpty(t, entries, "opencode install should land at least one skill")
	for _, e := range entries {
		name := e.Name()
		info, err := os.Lstat(filepath.Join(skillsDir, name))
		require.NoError(t, err, "skill %q should be installed", name)
		assert.Equal(t, os.FileMode(0), info.Mode()&os.ModeSymlink, "skill %q must be a real dir, not a symlink", name)
		assert.True(t, info.IsDir(), "skill %q should be a directory", name)
		// opencode keeps the things- prefix (no plugin namespace).
		assert.True(t, strings.HasPrefix(name, "things-"),
			"opencode skill %q must keep the things- prefix", name)
	}

	// The execute pointer carries the matching --harness flag.
	body, err := os.ReadFile(filepath.Join(skillsDir, "things-execute", "SKILL.md"))
	require.NoError(t, err, "things-execute should be installed")
	assert.Contains(t, string(body), "things prime executing --harness opencode",
		"opencode pointer must carry --harness opencode")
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

// TestSetupPiMaterializesExtension drives setupPi into an isolated HOME and
// confirms it materializes the embedded pi tree into
// ~/.pi/agent/extensions/things/{index.ts,package.json,skills/} and leaves
// ~/.pi/agent/settings.json untouched (no `pi install`, no packages[] entry).
// Skipped when pi isn't on PATH, since setupPi requires the binary on the path.
func TestSetupPiMaterializesExtension(t *testing.T) {
	if _, err := exec.LookPath("pi"); err != nil {
		t.Skip("pi not on PATH; setupPi requires the pi binary")
	}

	home := t.TempDir()
	t.Setenv("HOME", home)

	require.NoError(t, setupPi(true))

	extDir := filepath.Join(home, ".pi", "agent", "extensions", "things")
	for _, rel := range []string{"index.ts", "package.json", "skills"} {
		_, err := os.Stat(filepath.Join(extDir, rel))
		assert.NoError(t, err, "%s should be materialized in the extension dir", rel)
	}

	// The bundled discovery skills ride along as real subdirs.
	entries, err := os.ReadDir(filepath.Join(extDir, "skills"))
	require.NoError(t, err)
	assert.NotEmpty(t, entries, "the extension must ship at least one skill")

	// Auto-discovery means no settings.json mutation — setupPi must not create or
	// write the global settings file.
	_, err = os.Stat(filepath.Join(home, ".pi", "agent", "settings.json"))
	assert.True(t, os.IsNotExist(err), "setupPi must leave settings.json untouched")
}

// TestSetupPiRefreshesStaleFiles proves the RemoveAll+CopyFS refresh: a stale
// file planted in the extension dir does not survive a re-run, so each setup
// lands exactly the current embedded payload.
func TestSetupPiRefreshesStaleFiles(t *testing.T) {
	if _, err := exec.LookPath("pi"); err != nil {
		t.Skip("pi not on PATH; setupPi requires the pi binary")
	}

	home := t.TempDir()
	t.Setenv("HOME", home)

	require.NoError(t, setupPi(true))

	extDir := filepath.Join(home, ".pi", "agent", "extensions", "things")
	stale := filepath.Join(extDir, "stale.ts")
	require.NoError(t, os.WriteFile(stale, []byte("stale"), 0o644))

	require.NoError(t, setupPi(true))

	_, err := os.Stat(stale)
	assert.True(t, os.IsNotExist(err), "a stale file must not survive a re-run")
	assert.FileExists(t, filepath.Join(extDir, "index.ts"),
		"index.ts must be present after the refresh")
}

// TestMigrateRemoveStalePiPackages covers the TEMPORARY one-shot migration that
// strips stale things-owned entries from ~/.pi/agent/settings.json packages[].
func TestMigrateRemoveStalePiPackages(t *testing.T) {
	t.Run("removes stale entries, keeps others and unrelated keys", func(t *testing.T) {
		home := t.TempDir()
		t.Setenv("HOME", home)
		agentDir := filepath.Join(home, ".pi", "agent")
		require.NoError(t, os.MkdirAll(agentDir, 0o755))

		// Stale entry #1: existing dir ending in /harness/pi with the pi-things marker.
		staleDir := filepath.Join(home, "repo", "harness", "pi")
		require.NoError(t, os.MkdirAll(staleDir, 0o755))
		require.NoError(t, os.WriteFile(filepath.Join(staleDir, "package.json"),
			[]byte(`{"name":"pi-things"}`), 0o644))

		// Stale entry #2: dir is GONE — suffix match alone.
		goneStale := filepath.Join(home, "deleted-worktree", "plugins", "pi")

		// Non-things entry: a github: scheme source pi manages.
		const keepScheme = "github:someuser/some-pi-extension"

		settings := map[string]any{
			"theme": "dark",
			"packages": []any{
				staleDir,
				goneStale,
				keepScheme,
			},
		}
		raw, err := json.MarshalIndent(settings, "", "  ")
		require.NoError(t, err)
		settingsPath := filepath.Join(agentDir, "settings.json")
		require.NoError(t, os.WriteFile(settingsPath, raw, 0o644))

		require.NoError(t, migrateRemoveStalePiPackages(true))

		data, err := os.ReadFile(settingsPath)
		require.NoError(t, err)
		var got map[string]any
		require.NoError(t, json.Unmarshal(data, &got))

		assert.Equal(t, "dark", got["theme"], "unrelated top-level key must be preserved")
		pkgs, ok := got["packages"].([]any)
		require.True(t, ok, "packages must remain an array")
		assert.Equal(t, []any{keepScheme}, pkgs,
			"both stale entries gone, non-things entry kept")
	})

	t.Run("existing dir without the pi-things marker is kept", func(t *testing.T) {
		home := t.TempDir()
		t.Setenv("HOME", home)
		agentDir := filepath.Join(home, ".pi", "agent")
		require.NoError(t, os.MkdirAll(agentDir, 0o755))

		// An unrelated user dir that happens to end in /harness/pi. The suffix
		// matches, but its package.json name is not pi-things, so the marker gate
		// must keep it — pruning it would delete a stranger's settings entry.
		userDir := filepath.Join(home, "someone-else", "harness", "pi")
		require.NoError(t, os.MkdirAll(userDir, 0o755))
		require.NoError(t, os.WriteFile(filepath.Join(userDir, "package.json"),
			[]byte(`{"name":"not-ours"}`), 0o644))

		settings := map[string]any{"packages": []any{userDir}}
		raw, err := json.MarshalIndent(settings, "", "  ")
		require.NoError(t, err)
		settingsPath := filepath.Join(agentDir, "settings.json")
		require.NoError(t, os.WriteFile(settingsPath, raw, 0o644))

		require.NoError(t, migrateRemoveStalePiPackages(true))

		data, err := os.ReadFile(settingsPath)
		require.NoError(t, err)
		var got map[string]any
		require.NoError(t, json.Unmarshal(data, &got))
		assert.Equal(t, []any{userDir}, got["packages"],
			"an unrelated dir without the pi-things marker must be kept")
	})

	t.Run("no settings.json is a no-op", func(t *testing.T) {
		home := t.TempDir()
		t.Setenv("HOME", home)

		require.NoError(t, migrateRemoveStalePiPackages(true))

		_, err := os.Stat(filepath.Join(home, ".pi", "agent", "settings.json"))
		assert.True(t, os.IsNotExist(err), "migration must not create settings.json")
	})

	t.Run("no things entries leaves the file byte-identical", func(t *testing.T) {
		home := t.TempDir()
		t.Setenv("HOME", home)
		agentDir := filepath.Join(home, ".pi", "agent")
		require.NoError(t, os.MkdirAll(agentDir, 0o755))

		settingsPath := filepath.Join(agentDir, "settings.json")
		// Deliberately non-canonical formatting: if the migration rewrote the file,
		// MarshalIndent would normalize it and the byte compare would fail.
		original := []byte("{\"theme\":\"dark\",\"packages\":[\"github:x/y\"]}")
		require.NoError(t, os.WriteFile(settingsPath, original, 0o644))

		require.NoError(t, migrateRemoveStalePiPackages(true))

		after, err := os.ReadFile(settingsPath)
		require.NoError(t, err)
		assert.Equal(t, original, after, "a file with no things entries must not be rewritten")
	})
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
