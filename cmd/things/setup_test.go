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
		filepath.Join("codex", ".agents", "plugins", "marketplace.json"),
		filepath.Join(".claude-plugin", "marketplace.json"),
		filepath.Join("harness", "claude-code"),
		filepath.Join("harness", "opencode", "src", "plugin.ts"),
		filepath.Join("harness", "pi", "index.ts"),
		filepath.Join("harness", "pi", "package.json"),
		filepath.Join("codex", "plugins", "things", ".codex-plugin", "plugin.json"),
		filepath.Join("codex", "plugins", "things", "hooks.json"),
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

	codexSkill := filepath.Join(dest, "codex", "plugins", "things", "skills", "things-execute", "SKILL.md")
	info, err = os.Lstat(codexSkill)
	require.NoError(t, err, "codex plugin must ship things-execute/")
	assert.Equal(t, os.FileMode(0), info.Mode()&os.ModeSymlink,
		"staged codex skill must be a real file, not a symlink")
	body, err = os.ReadFile(codexSkill)
	require.NoError(t, err)
	assert.Contains(t, string(body), "things prime executing --harness codex",
		"the codex pointer must carry --harness codex")

	hookBody, err := os.ReadFile(filepath.Join(dest, "codex", "plugins", "things", "hooks.json"))
	require.NoError(t, err)
	assert.Contains(t, string(hookBody), `"command": "things prime"`,
		"codex plugin should inject bare prime until the slim-prime follow-up lands")

	marketplaceBody, err := os.ReadFile(filepath.Join(dest, "codex", ".agents", "plugins", "marketplace.json"))
	require.NoError(t, err)
	assert.Contains(t, string(marketplaceBody), `"path": "./plugins/things"`,
		"codex marketplace should point at the embedded plugin payload")
	require.NoError(t, validateCodexPluginPayload(filepath.Join(dest, "codex", "plugins", "things")))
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

// TestInstallOpencodePrunesRetiredSkillStrandedByRemoval is the end-to-end F2
// scenario: a machine that ran an older `things setup opencode` has
// things-start-project on disk from before start-project left the manifest.
// installOpencode's copy loop only refreshes names still in the current
// manifest, so without removeRetiredSkills pruning the things-prefixed form
// too, this dir would never get cleaned up. Confirms the stale dir is gone
// and the live skills still land correctly alongside it.
func TestInstallOpencodePrunesRetiredSkillStrandedByRemoval(t *testing.T) {
	assetRoot := t.TempDir()
	require.NoError(t, ensureAssets(assetRoot))

	opencodeRoot := t.TempDir()
	stale := filepath.Join(opencodeRoot, "skills", "things-start-project")
	require.NoError(t, os.MkdirAll(stale, 0o755))
	// A real prior install left a `things prime` pointer here — that mark is
	// what lets cleanup recognize the stranded dir as ours to prune.
	require.NoError(t, os.WriteFile(filepath.Join(stale, "SKILL.md"),
		[]byte("things prime start-project --harness opencode\n"), 0o644))

	require.NoError(t, installOpencode(opencodeRoot, assetRoot))

	_, err := os.Lstat(stale)
	assert.True(t, os.IsNotExist(err), "things-start-project should be pruned as a retired skill")

	for _, name := range []string{"things-planning", "things-triage", "things-execute"} {
		info, err := os.Lstat(filepath.Join(opencodeRoot, "skills", name))
		require.NoErrorf(t, err, "live skill %q should still be installed", name)
		assert.Truef(t, info.IsDir(), "live skill %q should be a directory", name)
	}
}

func TestValidateCodexPluginPayload(t *testing.T) {
	assetRoot := t.TempDir()
	require.NoError(t, ensureAssets(assetRoot))

	require.NoError(t, validateCodexPluginPayload(filepath.Join(assetRoot, "codex", "plugins", "things")))
}

func TestValidateCodexPluginPayloadRejectsInvalidShape(t *testing.T) {
	pluginDir := t.TempDir()
	require.NoError(t, os.MkdirAll(filepath.Join(pluginDir, ".codex-plugin"), 0o755))
	require.NoError(t, os.MkdirAll(filepath.Join(pluginDir, "skills", "things-execute"), 0o755))
	require.NoError(t, os.WriteFile(filepath.Join(pluginDir, "skills", "things-execute", "SKILL.md"), []byte("ok"), 0o644))

	require.NoError(t, os.WriteFile(filepath.Join(pluginDir, ".codex-plugin", "plugin.json"), []byte(`{
		"name":"things",
		"version":"0.1.0",
		"description":"things",
		"author":{"name":"Michael Dwan"},
		"skills":"./skills/",
		"hooks":"./hooks.json",
		"interface":{
			"displayName":"Things",
			"shortDescription":"Use things.",
			"longDescription":"Use things from Codex.",
			"developerName":"Michael Dwan",
			"category":"Productivity",
			"capabilities":["Write"]
		}
	}`), 0o644))
	require.NoError(t, os.WriteFile(filepath.Join(pluginDir, "hooks.json"), []byte(`{"hooks":{"SessionStart":[{"matcher":"","hooks":[{"type":"command","command":"things prime"}]}]}}`), 0o644))

	err := validateCodexPluginPayload(pluginDir)
	require.Error(t, err)
	assert.Contains(t, err.Error(), "must not declare hooks")
}

func TestValidateCodexHooksRejectsUnexpectedShape(t *testing.T) {
	tests := []struct {
		name    string
		body    string
		wantErr string
	}{
		{
			name:    "missing SessionStart",
			body:    `{"hooks":{"Stop":[{"matcher":"","hooks":[{"type":"command","command":"things prime"}]}]}}`,
			wantErr: "exactly one SessionStart",
		},
		{
			name:    "extra event",
			body:    `{"hooks":{"SessionStart":[{"matcher":"","hooks":[{"type":"command","command":"things prime"}]}],"Stop":[{"matcher":"","hooks":[{"type":"command","command":"things prime"}]}]}}`,
			wantErr: "exactly one SessionStart",
		},
		{
			name:    "wrong matcher",
			body:    `{"hooks":{"SessionStart":[{"matcher":"project","hooks":[{"type":"command","command":"things prime"}]}]}}`,
			wantErr: "matcher must be empty",
		},
		{
			name:    "extra command",
			body:    `{"hooks":{"SessionStart":[{"matcher":"","hooks":[{"type":"command","command":"things prime"},{"type":"command","command":"echo nope"}]}]}}`,
			wantErr: "exactly one hook",
		},
		{
			name:    "wrong type",
			body:    `{"hooks":{"SessionStart":[{"matcher":"","hooks":[{"type":"prompt","command":"things prime"}]}]}}`,
			wantErr: "must run command",
		},
		{
			name:    "wrong command",
			body:    `{"hooks":{"SessionStart":[{"matcher":"","hooks":[{"type":"command","command":"things prime executing"}]}]}}`,
			wantErr: "must run command",
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			path := filepath.Join(t.TempDir(), "hooks.json")
			require.NoError(t, os.WriteFile(path, []byte(tt.body), 0o644))

			err := validateCodexHooks(path)
			require.Error(t, err)
			assert.Contains(t, err.Error(), tt.wantErr)
		})
	}
}

func TestSetupCodexUsesLocalMarketplaceFlow(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)

	binDir := t.TempDir()
	logPath := filepath.Join(t.TempDir(), "codex.log")
	fakeCodex := filepath.Join(binDir, "codex")
	require.NoError(t, os.WriteFile(fakeCodex, []byte("#!/bin/sh\nprintf '%s\\n' \"$*\" >> \"$CODEX_LOG\"\n"), 0o755))
	t.Setenv("CODEX_LOG", logPath)
	t.Setenv("PATH", binDir+string(os.PathListSeparator)+os.Getenv("PATH"))

	oldStdout := os.Stdout
	r, w, err := os.Pipe()
	require.NoError(t, err)
	os.Stdout = w
	defer func() {
		os.Stdout = oldStdout
	}()
	err = setupCodex(true)
	require.NoError(t, w.Close())
	require.NoError(t, err)

	var out map[string]string
	require.NoError(t, json.NewDecoder(r).Decode(&out))
	assert.Equal(t, "codex", out["agent"])
	assert.Equal(t, "ok", out["status"])

	assetRoot := filepath.Join(home, ".local", "share", "things", "plugins")
	codexRoot := filepath.Join(assetRoot, "codex")
	pluginDir := filepath.Join(codexRoot, "plugins", "things")
	assert.Equal(t, pluginDir, out["plugin"])
	require.NoError(t, validateCodexPluginPayload(pluginDir))

	callsRaw, err := os.ReadFile(logPath)
	require.NoError(t, err)
	calls := strings.Split(strings.TrimSpace(string(callsRaw)), "\n")
	assert.Equal(t, []string{
		"plugin remove things@things",
		"plugin marketplace remove things",
		"plugin marketplace add " + codexRoot,
		"plugin add things@things",
	}, calls)
}

func TestSetupCodexFailsOnUnexpectedRemovalError(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)

	binDir := t.TempDir()
	fakeCodex := filepath.Join(binDir, "codex")
	require.NoError(t, os.WriteFile(fakeCodex, []byte(`#!/bin/sh
if [ "$*" = "plugin marketplace remove things" ]; then
  echo "database locked" >&2
  exit 42
fi
exit 0
`), 0o755))
	t.Setenv("PATH", binDir+string(os.PathListSeparator)+os.Getenv("PATH"))

	err := setupCodex(true)
	require.Error(t, err)
	assert.Contains(t, err.Error(), "remove marketplace")
	assert.Contains(t, err.Error(), "database locked")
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
		skill := filepath.Join(dir, "planning")
		require.NoError(t, os.MkdirAll(filepath.Join(skill, "nested"), 0o755))
		// A real installed skill dir carries a `things prime` pointer SKILL.md;
		// that is what marks it ours to prune.
		require.NoError(t, os.WriteFile(filepath.Join(skill, "SKILL.md"),
			[]byte("things prime planning --harness opencode\n"), 0o644))
		require.NoError(t, removeRetiredSkills(dir))
		_, err := os.Lstat(skill)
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

	// A name that has left manifest.json entirely (start-project) must still be
	// pruned in both forms — bare (the pre-things- scheme) and things-prefixed
	// (the live opencode scheme at the time it was removed) — otherwise
	// removing a skill from the manifest silently stops cleaning up an
	// already-installed dir from before the removal, stranding it on the
	// user's machine forever. This is the F2 guard end to end: the copy loop
	// in installOpencode only refreshes names still in the manifest, so a
	// retired name's things-<name> dir has no other path to get pruned.
	t.Run("name removed from the manifest is pruned bare and things-prefixed", func(t *testing.T) {
		dir := t.TempDir()
		for _, name := range []string{"start-project", "things-start-project"} {
			skill := filepath.Join(dir, name)
			require.NoError(t, os.MkdirAll(skill, 0o755))
			require.NoError(t, os.WriteFile(filepath.Join(skill, "SKILL.md"),
				[]byte("things prime start-project --harness opencode\n"), 0o644))
		}
		require.NoError(t, removeRetiredSkills(dir))
		_, err := os.Lstat(filepath.Join(dir, "start-project"))
		assert.True(t, os.IsNotExist(err), "the bare retired name should be pruned")
		_, err = os.Lstat(filepath.Join(dir, "things-start-project"))
		assert.True(t, os.IsNotExist(err), "the things-prefixed retired name should be pruned")
	})

	// The opencode skills dir is shared with the user's own skills, so cleanup
	// must not delete a same-named dir this tool never created. A user skill
	// named `start-project` carries its own SKILL.md, not a `things prime`
	// pointer, and must survive.
	t.Run("user-owned dir with a retired name survives", func(t *testing.T) {
		dir := t.TempDir()
		mine := filepath.Join(dir, "start-project")
		require.NoError(t, os.MkdirAll(mine, 0o755))
		require.NoError(t, os.WriteFile(filepath.Join(mine, "SKILL.md"),
			[]byte("# my own start-project skill\n"), 0o644))
		require.NoError(t, removeRetiredSkills(dir))
		_, err := os.Lstat(mine)
		assert.NoError(t, err, "a user's own same-named skill must not be deleted")
	})
}
