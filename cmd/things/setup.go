package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
)

type SetupCmd struct {
	Target string `arg:"" enum:"all,claude-code,opencode,pi" help:"Which agent to set up: all, claude-code, opencode, or pi."`
	JSON   bool   `help:"Emit JSON status to stdout."`
}

// canonicalSkills are the thin discovery skills shipped to user harnesses. Each
// is a one-line pointer to `things prime <topic>` (topic is the skill name with
// the `things-` prefix stripped); the procedure itself lives in the binary, so
// the installed copies never go stale. The top-level `skills/` directory is the
// single source of truth.
var canonicalSkills = []string{"things-planning", "things-working", "things-triage", "things-start-project"}

// extraSkills are skills shipped to user harnesses that are NOT thin pointers
// to `things prime <topic>`. They carry their own procedure and don't require
// a matching prime topic. Installed alongside canonicalSkills by setup.
var extraSkills = []string{"things-execute"}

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
	return filepath.Join(home, ".local", "share", "things", "plugins"), nil
}

// ensureAssets copies plugin assets from the source repo to the installed
// plugins directory, refreshing every time to pick up changes.
func ensureAssets() (string, error) {
	dest, err := installedPluginsDir()
	if err != nil {
		return "", err
	}
	src, err := findRepoAssets()
	if err != nil {
		// No repo checkout — use whatever is already installed.
		if fileExists(filepath.Join(dest, ".claude-plugin", "marketplace.json")) {
			return dest, nil
		}
		return "", fmt.Errorf("plugin assets not found at %s. Run `things setup` from the agent-tasks repo to populate them", dest)
	}
	if err := os.MkdirAll(dest, 0o755); err != nil {
		return "", fmt.Errorf("creating plugin directory: %w", err)
	}
	for _, sub := range []string{".claude-plugin", "plugins", "skills"} {
		target := filepath.Join(dest, sub)
		if err := os.RemoveAll(target); err != nil {
			return "", fmt.Errorf("removing old %s: %w", sub, err)
		}
		if err := os.CopyFS(target, os.DirFS(filepath.Join(src, sub))); err != nil {
			return "", err
		}
	}
	// Stage the discovery skills into the claude-code plugin payload so
	// `claude plugin install` ships them (plugins auto-discover skills/<name>/).
	// We materialize real files rather than a symlink into the top-level
	// skills/ — claude copies the plugin into its cache, and a relative
	// symlink escaping the plugin root would dangle there.
	pluginSkills := filepath.Join(dest, "plugins", "claude-code", "skills")
	if err := os.RemoveAll(pluginSkills); err != nil {
		return "", fmt.Errorf("removing old plugin skills: %w", err)
	}
	if err := os.CopyFS(pluginSkills, os.DirFS(filepath.Join(src, "skills"))); err != nil {
		return "", fmt.Errorf("staging plugin skills: %w", err)
	}
	return dest, nil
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
	root, err := ensureAssets()
	if err != nil {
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
		return fmt.Errorf("pi setup requires running from the agent-tasks repo")
	}
	pluginDir := filepath.Join(repoRoot, "plugins", "pi")
	if !fileExists(filepath.Join(pluginDir, "package.json")) {
		return fmt.Errorf("pi plugin not found at %s", pluginDir)
	}

	if !asJSON {
		fmt.Fprintf(os.Stderr, "  installing package from %s\n", pluginDir)
	}
	cmd := exec.Command("pi", "install", pluginDir, "--approve")
	out, err := cmd.CombinedOutput()
	if err != nil {
		return fmt.Errorf("pi install: %s", strings.TrimSpace(string(out)))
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

	// Prefer the repo source directly — edits are live, no copy step.
	// Fall back to the installed copy for binary-only installs.
	var assetRoot string
	if repoRoot, err := findRepoAssets(); err == nil {
		assetRoot = repoRoot
	} else {
		root, err := ensureAssets()
		if err != nil {
			return err
		}
		assetRoot = root
	}
	source := filepath.Join(assetRoot, "plugins", "opencode", "src", "plugin.ts")
	if !fileExists(source) {
		return fmt.Errorf("opencode plugin not found at %s", source)
	}

	home, err := os.UserHomeDir()
	if err != nil {
		return err
	}
	pluginsDir := filepath.Join(home, ".config", "opencode", "plugins")
	if err := os.MkdirAll(pluginsDir, 0o755); err != nil {
		return err
	}
	link := filepath.Join(pluginsDir, "things.ts")
	if err := replaceSymlink(link, source); err != nil {
		return err
	}

	// Install the discovery skills into opencode's global skills location.
	// opencode follows a symlink convention here too, so point each at the
	// canonical skills/ source — edits stay live, no copy to re-sync.
	skillsDir := filepath.Join(home, ".config", "opencode", "skills")
	if err := os.MkdirAll(skillsDir, 0o755); err != nil {
		return err
	}
	allSkills := slices.Concat(canonicalSkills, extraSkills)
	for _, name := range allSkills {
		target := filepath.Join(assetRoot, "skills", name)
		if !fileExists(filepath.Join(target, "SKILL.md")) {
			return fmt.Errorf("skill %q not found at %s", name, target)
		}
		if err := replaceSymlink(filepath.Join(skillsDir, name), target); err != nil {
			return err
		}
	}

	// Remove stale symlinks left by earlier skill names (e.g. the bare verbs
	// renamed to things-*). A prior run may have pointed these at either the
	// repo checkout or the installed copy, so check both roots. Only symlinks
	// into one of our skills/ trees are touched — user-installed links are left
	// alone.
	assetRoots := []string{assetRoot}
	if installed, err := installedPluginsDir(); err == nil && installed != assetRoot {
		assetRoots = append(assetRoots, installed)
	}
	if err := removeStaleSkillSymlinks(skillsDir, assetRoots, allSkills); err != nil {
		return err
	}

	if asJSON {
		return json.NewEncoder(os.Stdout).Encode(map[string]string{
			"agent":   "opencode",
			"status":  "ok",
			"symlink": link,
			"target":  source,
			"skills":  skillsDir,
		})
	}
	fmt.Fprintf(os.Stderr, "  symlinked %s -> %s\n", link, source)
	fmt.Fprintf(os.Stderr, "  installed %d skills into %s\n", len(allSkills), skillsDir)
	fmt.Fprintln(os.Stderr, "  done. Restart opencode to activate.")
	return nil
}

// removeStaleSkillSymlinks unlinks entries in skillsDir that point into any
// assetRoot/skills/ tree but are no longer present in allSkills. It leaves real
// files, directories, and externally-managed symlinks untouched.
func removeStaleSkillSymlinks(skillsDir string, assetRoots []string, allSkills []string) error {
	entries, err := os.ReadDir(skillsDir)
	if err != nil {
		return err
	}
	skillRoots := make([]string, len(assetRoots))
	for i, root := range assetRoots {
		skillRoots[i] = filepath.Join(root, "skills") + string(filepath.Separator)
	}
	for _, e := range entries {
		if e.Type()&os.ModeSymlink == 0 {
			continue // only prune symlinks; leave real files and directories alone
		}
		name := e.Name()
		if slices.Contains(allSkills, name) {
			continue
		}
		linkPath := filepath.Join(skillsDir, name)
		target, err := os.Readlink(linkPath)
		if err != nil {
			continue // unreadable link (TOCTOU race or broken) — not ours to prune
		}
		if !filepath.IsAbs(target) {
			target = filepath.Join(skillsDir, target)
		}
		target = filepath.Clean(target)
		for _, prefix := range skillRoots {
			if strings.HasPrefix(target, prefix) {
				if err := os.Remove(linkPath); err != nil {
					return fmt.Errorf("remove stale skill symlink %q: %w", linkPath, err)
				}
				break
			}
		}
	}
	return nil
}

// replaceSymlink ensures link is a symlink pointing at target. It replaces an
// existing symlink but refuses to clobber a real file.
func replaceSymlink(link, target string) error {
	info, err := os.Lstat(link)
	switch {
	case err == nil && info.Mode()&os.ModeSymlink != 0:
		if err := os.Remove(link); err != nil {
			return err
		}
	case err == nil:
		return fmt.Errorf("%s exists and is not a symlink — remove it manually", link)
	case !os.IsNotExist(err):
		return err
	}
	return os.Symlink(target, link)
}

func runAllowingAlready(cmd *exec.Cmd, label string) error {
	out, err := cmd.CombinedOutput()
	if err == nil {
		return nil
	}
	if strings.Contains(strings.ToLower(string(out)), "already") {
		return nil
	}
	return fmt.Errorf("%s: %s", label, strings.TrimSpace(string(out)))
}

func fileExists(p string) bool {
	_, err := os.Stat(p)
	return err == nil
}
