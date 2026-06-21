package main

import (
	"embed"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"strings"

	"github.com/michaeldwan/things/prime"
)

// embeddedAssets holds the dep-free setup assets baked into the binary so
// `things setup` works with no repo checkout. The tree is staged into
// cmd/things/embedded/ by the `embed-assets` mise task (.claude-plugin/,
// harness/claude-code/, harness/opencode/src/plugin.ts, plus the generated
// per-harness skill trees: claude-code's bare-named skills inside its plugin
// payload and opencode's things-prefixed skills at embedded/skills/) before
// `go build` embeds it — mirroring how internal/web embeds the mise-built SPA
// from the web package (webassets). all: pulls in dotfiles like .claude-plugin. Only
// embedded/.gitkeep is committed; the rest is gitignored.
//
//go:embed all:embedded
var embeddedAssets embed.FS

type SetupCmd struct {
	Target string `arg:"" enum:"all,claude-code,opencode,pi" help:"Which agent to set up: all, claude-code, opencode, or pi."`
	JSON   bool   `help:"Emit JSON status to stdout."`
}

func (c *SetupCmd) Run() error {
	switch c.Target {
	case "claude-code":
		return setupClaudeCode(c.JSON)
	case "opencode":
		return setupOpencode(c.JSON)
	case "pi":
		return setupPi(c.JSON)
	case "all":
		return setupAll(c.JSON)
	}
	return nil
}

func setupAll(asJSON bool) error {
	type agentSetup struct {
		name string
		fn   func(bool) error
	}
	agents := []agentSetup{
		{"claude-code", setupClaudeCode},
		{"opencode", setupOpencode},
		{"pi", setupPi},
	}
	var errs []error
	succeeded := 0
	for _, a := range agents {
		if err := a.fn(asJSON); err != nil {
			if !asJSON {
				fmt.Fprintf(os.Stderr, "  skipped: %s\n", err)
			} else {
				_ = json.NewEncoder(os.Stdout).Encode(map[string]string{
					"agent":  a.name,
					"status": "skipped",
					"reason": err.Error(),
				})
			}
			errs = append(errs, err)
		} else {
			succeeded++
		}
	}
	if succeeded == 0 {
		return fmt.Errorf("no agents were set up: %w", errors.Join(errs...))
	}
	return nil
}

func installedPluginsDir() (string, error) {
	home, err := os.UserHomeDir()
	if err != nil {
		return "", err
	}
	// Runtime install location on the user's machine, NOT a repo-source path. The
	// repo-source packaging dir was renamed plugins/ -> harness/; this on-disk
	// directory name is intentionally retained so existing installs keep working.
	return filepath.Join(home, ".local", "share", "things", "plugins"), nil
}

// ensureAssets materializes the embedded asset tree into dest, refreshing every
// time to pick up changes. The source is baked into the binary (see
// embeddedAssets), so this works with no repo checkout. dest is a parameter so
// tests can target a t.TempDir(); production callers pass installedPluginsDir().
//
// The embed-assets build step generates the per-harness skill trees and stages
// them: claude-code's bare-named skills are already inside its plugin payload
// (embedded/harness/claude-code/skills/), and opencode's things-prefixed skills
// are at embedded/skills/. ensureAssets only copies what the build produced —
// the bare-name flip on a Claude reinstall is handled by this wholesale payload
// replacement (RemoveAll + CopyFS drops any stale things-execute/).
func ensureAssets(dest string) error {
	// Strip the embedded/ staging prefix so the subtree matches the staged
	// layout: skills/, .claude-plugin/, harness/ at the root.
	assets, err := fs.Sub(embeddedAssets, "embedded")
	if err != nil {
		return fmt.Errorf("rooting embedded assets: %w", err)
	}
	if err := os.MkdirAll(dest, 0o755); err != nil {
		return fmt.Errorf("creating plugin directory: %w", err)
	}
	for _, sub := range []string{".claude-plugin", "harness", "skills"} {
		target := filepath.Join(dest, sub)
		if err := os.RemoveAll(target); err != nil {
			return fmt.Errorf("removing old %s: %w", sub, err)
		}
		subFS, err := fs.Sub(assets, sub)
		if err != nil {
			return fmt.Errorf("reading embedded %s: %w", sub, err)
		}
		if err := os.CopyFS(target, subFS); err != nil {
			return fmt.Errorf("copying %s: %w", sub, err)
		}
	}
	return nil
}

func findRepoAssets() (string, error) {
	cwd, err := os.Getwd()
	if err != nil {
		return "", err
	}
	dir := cwd
	for {
		if fileExists(filepath.Join(dir, ".claude-plugin", "marketplace.json")) {
			return dir, nil
		}
		parent := filepath.Dir(dir)
		if parent == dir {
			return "", fmt.Errorf("no marketplace.json found walking up from %s", cwd)
		}
		dir = parent
	}
}

func setupClaudeCode(asJSON bool) error {
	if !asJSON {
		fmt.Fprintln(os.Stderr, "==> claude-code")
	}
	if _, err := exec.LookPath("claude"); err != nil {
		return fmt.Errorf("claude CLI not found. Install it from https://docs.anthropic.com/en/docs/claude-code")
	}
	root, err := installedPluginsDir()
	if err != nil {
		return err
	}
	if err := ensureAssets(root); err != nil {
		return err
	}
	if !asJSON {
		fmt.Fprintf(os.Stderr, "  adding marketplace from %s\n", root)
	}
	if err := runAllowingAlready(exec.Command("claude", "plugin", "marketplace", "add", root), "add marketplace"); err != nil {
		return err
	}
	// Refresh the marketplace metadata from the local source so the reinstall
	// below pulls the current payload (including freshly staged skills).
	if err := runAllowingAlready(exec.Command("claude", "plugin", "marketplace", "update", "things"), "update marketplace"); err != nil {
		return err
	}
	if !asJSON {
		fmt.Fprintln(os.Stderr, "  installing plugin")
	}
	// claude keys its plugin cache by version, and ours is static, so a plain
	// `install` no-ops when the plugin is already present and never re-copies
	// edited skills. Uninstall first (best-effort — ignore "not installed") so
	// the install always lands the current payload. Enabled state survives.
	_, _ = exec.Command("claude", "plugin", "uninstall", "things@things", "--scope", "user", "-y").CombinedOutput()
	if err := runAllowingAlready(exec.Command("claude", "plugin", "install", "things@things", "--scope", "user"), "install plugin"); err != nil {
		return err
	}
	if asJSON {
		return json.NewEncoder(os.Stdout).Encode(map[string]string{"agent": "claude-code", "status": "ok"})
	}
	fmt.Fprintln(os.Stderr, "  done. Restart Claude Code to activate.")
	return nil
}

func setupPi(asJSON bool) error {
	if !asJSON {
		fmt.Fprintln(os.Stderr, "==> pi")
	}
	if _, err := exec.LookPath("pi"); err != nil {
		return fmt.Errorf("pi CLI not found. Install it from https://pi.dev")
	}

	// Global install (no -l) writes to the user's pi settings so things is
	// available across every project, not just this repo. An absolute path to
	// the plugin directory keeps the reference valid regardless of cwd.
	repoRoot, err := findRepoAssets()
	if err != nil {
		return fmt.Errorf("pi setup requires running from the things repo")
	}
	pluginDir := filepath.Join(repoRoot, "harness", "pi")
	if !fileExists(filepath.Join(pluginDir, "package.json")) {
		return fmt.Errorf("pi plugin not found at %s", pluginDir)
	}
	// pi installs from the repo and its skills/ symlink targets the generated
	// dist/skills/pi tree (gitignored). On a fresh checkout that hasn't built,
	// the symlink dangles and `pi install` would ship zero skills silently —
	// fail loudly instead, pointing at the build step that materializes them.
	if entries, err := os.ReadDir(filepath.Join(pluginDir, "skills")); err != nil || len(entries) == 0 {
		return fmt.Errorf("pi skills not generated — run `mise run embed-assets` (or `mise run build`) first to stage them")
	}

	if !asJSON {
		fmt.Fprintf(os.Stderr, "  installing package from %s\n", pluginDir)
	}
	cmd := exec.Command("pi", "install", pluginDir, "--approve")
	out, err := cmd.CombinedOutput()
	if err != nil {
		return fmt.Errorf("pi install: %w: %s", err, strings.TrimSpace(string(out)))
	}
	if asJSON {
		return json.NewEncoder(os.Stdout).Encode(map[string]string{
			"agent":  "pi",
			"status": "ok",
			"plugin": pluginDir,
		})
	}
	fmt.Fprintln(os.Stderr, "  done. Restart pi to activate.")
	return nil
}

func setupOpencode(asJSON bool) error {
	if !asJSON {
		fmt.Fprintln(os.Stderr, "==> opencode")
	}

	// Materialize the embedded assets, then copy the opencode plugin and skills
	// out of them. Sourcing from the binary (not a repo checkout) means setup
	// works anywhere; copying instead of symlinking means no link dangles when
	// the repo moves, and a renamed-away skill can be pruned by name.
	assetRoot, err := installedPluginsDir()
	if err != nil {
		return err
	}
	if err := ensureAssets(assetRoot); err != nil {
		return err
	}

	home, err := os.UserHomeDir()
	if err != nil {
		return err
	}
	opencodeRoot := filepath.Join(home, ".config", "opencode")
	if err := installOpencode(opencodeRoot, assetRoot); err != nil {
		return err
	}

	pluginPath := filepath.Join(opencodeRoot, "plugins", "things.ts")
	skillsDir := filepath.Join(opencodeRoot, "skills")
	if asJSON {
		return json.NewEncoder(os.Stdout).Encode(map[string]string{
			"agent":  "opencode",
			"status": "ok",
			"plugin": pluginPath,
			"skills": skillsDir,
		})
	}
	fmt.Fprintf(os.Stderr, "  copied plugin to %s\n", pluginPath)
	fmt.Fprintf(os.Stderr, "  installed skills into %s\n", skillsDir)
	fmt.Fprintln(os.Stderr, "  done. Restart opencode to activate.")
	return nil
}

// installOpencode copies the opencode plugin and the discovery skills from a
// materialized asset root into opencodeRoot (~/.config/opencode in production, a
// t.TempDir() under test). Everything lands as real files and directories — no
// symlinks. opencodeRoot's skills/ is shared with the user's own skills, so
// stale entries can't be cleaned by wiping the dir; instead retired things-owned
// names are pruned explicitly and user entries are left untouched.
func installOpencode(opencodeRoot, assetRoot string) error {
	// The plugin's sole import is type-only (erased by Bun at load), so a copied
	// plugin.ts runs with no node_modules — ship it by copy, no bundling.
	source := filepath.Join(assetRoot, "harness", "opencode", "src", "plugin.ts")
	if !fileExists(source) {
		return fmt.Errorf("opencode plugin not found at %s", source)
	}
	pluginsDir := filepath.Join(opencodeRoot, "plugins")
	if err := os.MkdirAll(pluginsDir, 0o755); err != nil {
		return err
	}
	if err := copyFile(filepath.Join(pluginsDir, "things.ts"), source); err != nil {
		return fmt.Errorf("copying opencode plugin: %w", err)
	}

	skillsDir := filepath.Join(opencodeRoot, "skills")
	if err := os.MkdirAll(skillsDir, 0o755); err != nil {
		return err
	}
	// The opencode skill names come from the staged embedded/skills/ tree, which
	// the embed-assets step generated from the manifest (things-prefixed). No
	// hardcoded list — adding a skill to the manifest ships it here automatically.
	srcSkills := filepath.Join(assetRoot, "skills")
	entries, err := os.ReadDir(srcSkills)
	if err != nil {
		return fmt.Errorf("reading staged skills: %w", err)
	}
	for _, e := range entries {
		if !e.IsDir() {
			continue
		}
		name := e.Name()
		src := filepath.Join(srcSkills, name)
		if !fileExists(filepath.Join(src, "SKILL.md")) {
			return fmt.Errorf("skill %q not found at %s", name, src)
		}
		dst := filepath.Join(skillsDir, name)
		// RemoveAll first: os.CopyFS refuses to overwrite, and this also clears a
		// leftover symlink from the old scheme (RemoveAll drops the link itself,
		// not its target).
		if err := os.RemoveAll(dst); err != nil {
			return fmt.Errorf("clearing old skill %q: %w", name, err)
		}
		if err := os.CopyFS(dst, os.DirFS(src)); err != nil {
			return fmt.Errorf("copying skill %q: %w", name, err)
		}
	}

	return removeRetiredSkills(skillsDir)
}

// removeRetiredSkills deletes any retired-name entry from skillsDir — a leftover
// symlink from the old scheme or a copied dir from a prior run — leaving
// user-owned entries untouched. Removing a name that isn't present is a no-op.
//
// The retired names are the bare (unprefixed) manifest skill names: opencode now
// ships each skill as things-<name>, so the bare <name> an earlier run installed
// is exactly the stale entry to prune. Reading them from the manifest (via
// prime.SkillNames) instead of a hardcoded literal keeps the prune list from
// drifting when a skill is added or renamed. Bare names, not a things-* sweep: a
// user may own a things-* skill, but these unprefixed verbs were only ever ours.
func removeRetiredSkills(skillsDir string) error {
	names, err := prime.SkillNames()
	if err != nil {
		return err
	}
	for _, name := range names {
		if err := os.RemoveAll(filepath.Join(skillsDir, name)); err != nil {
			return fmt.Errorf("removing retired skill %q: %w", name, err)
		}
	}
	return nil
}

// copyFile writes src's contents to dst as a real file, replacing any existing
// file or symlink at dst. It removes dst first so a leftover symlink isn't
// followed — writing through it would clobber the link's target rather than
// replace the link.
func copyFile(dst, src string) error {
	data, err := os.ReadFile(src)
	if err != nil {
		return fmt.Errorf("reading %s: %w", src, err)
	}
	if err := os.Remove(dst); err != nil && !os.IsNotExist(err) {
		return fmt.Errorf("clearing %s: %w", dst, err)
	}
	if err := os.WriteFile(dst, data, 0o644); err != nil {
		return fmt.Errorf("writing %s: %w", dst, err)
	}
	return nil
}

func runAllowingAlready(cmd *exec.Cmd, label string) error {
	out, err := cmd.CombinedOutput()
	if err == nil {
		return nil
	}
	if strings.Contains(strings.ToLower(string(out)), "already") {
		return nil
	}
	return fmt.Errorf("%s: %w: %s", label, err, strings.TrimSpace(string(out)))
}

func fileExists(p string) bool {
	_, err := os.Stat(p)
	return err == nil
}
