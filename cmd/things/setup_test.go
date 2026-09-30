package main

import (
	"os"
	"os/exec"
	"path/filepath"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// TestEnsureAssetsMaterializesEmbeddedTree drives ensureAssets into a temp
// destination and confirms the full dep-free asset tree comes out of the
// embedded FS — no repo checkout, no node_modules, no network.
func TestEnsureAssetsMaterializesEmbeddedTree(t *testing.T) {
	dest := t.TempDir()
	// Run twice: the second call exercises the RemoveAll-before-CopyFS refresh
	// path (os.CopyFS errors on pre-existing files), the contract the doc comment
	// promises on every `things setup`.
	require.NoError(t, ensureAssets(dest))
	require.NoError(t, ensureAssets(dest))

	for _, rel := range []string{
		filepath.Join(".claude-plugin", "marketplace.json"),
		filepath.Join("harness", "claude-code"),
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
	// symlink). pi resolves its own SDK peer dep at load, so no node_modules.
	// setupPi installs this one canonical dir with no repo checkout.
	piSkill := filepath.Join(dest, "harness", "pi", "skills", "things-execute", "SKILL.md")
	info, err = os.Lstat(piSkill)
	require.NoError(t, err, "pi package must ship things-execute/")
	assert.Equal(t, os.FileMode(0), info.Mode()&os.ModeSymlink,
		"staged pi skill must be a real file, not a symlink")
	body, err = os.ReadFile(piSkill)
	require.NoError(t, err)
	assert.Contains(t, string(body), "things prime executing --harness pi",
		"the pi pointer must carry --harness pi")

	// Beside it, the MCP-backed skills (real files from dist/skills/pi-mcp) the
	// extension registers instead for a project on the things MCP server.
	piMCPSkill := filepath.Join(dest, "harness", "pi", "skills-mcp", "things-execute", "SKILL.md")
	info, err = os.Lstat(piMCPSkill)
	require.NoError(t, err, "pi package must ship skills-mcp/things-execute/")
	assert.Equal(t, os.FileMode(0), info.Mode()&os.ModeSymlink,
		"staged pi MCP skill must be a real file, not a symlink")
	body, err = os.ReadFile(piMCPSkill)
	require.NoError(t, err)
	assert.Contains(t, string(body), "`mcp__things__prime`",
		"the pi MCP pointer must load its topic from the MCP prime tool")

	// Only package.json + index.ts + skills/ + skills-mcp/ are embedded under harness/pi —
	// tsconfig.json and package-lock.json are intentionally excluded because
	// neither is needed at load.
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

// TestSetupPiMaterializesExtension drives setupPi into an isolated HOME and
// confirms it materializes the embedded pi tree into
// ~/.pi/agent/extensions/things/{index.ts,package.json,skills/,skills-mcp/} and leaves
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
	for _, rel := range []string{"index.ts", "package.json", "skills", "skills-mcp"} {
		_, err := os.Stat(filepath.Join(extDir, rel))
		assert.NoError(t, err, "%s should be materialized in the extension dir", rel)
	}

	// Both skill trees ride along as real subdirs.
	for _, tree := range []string{"skills", "skills-mcp"} {
		entries, err := os.ReadDir(filepath.Join(extDir, tree))
		require.NoError(t, err)
		assert.NotEmpty(t, entries, "the extension must ship at least one skill in %s", tree)
	}

	// Auto-discovery means no settings.json mutation — setupPi must not create or
	// write the global settings file.
	_, err := os.Stat(filepath.Join(home, ".pi", "agent", "settings.json"))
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
