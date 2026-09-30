package main

import (
	"embed"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
)

// embeddedAssets holds the dep-free setup assets baked into the binary so
// `things setup` works with no repo checkout. The tree is staged into
// cmd/things/embedded/ by the `embed-assets` mise task — .claude-plugin/,
// harness/claude-code/ (with its bare-named skills), and harness/pi/
// (package.json + index.ts + the resolved skills and skills-mcp trees), before `go build`
// embeds it. Mirrors how internal/web embeds the mise-built SPA from the web
// package (webassets). all: pulls in dotfiles like .claude-plugin. Only
// embedded/.gitkeep is committed; the rest is gitignored.
//
//go:embed all:embedded
var embeddedAssets embed.FS

type SetupCmd struct {
	Target string `arg:"" enum:"all,claude-code,pi" help:"Which agent to set up: all, claude-code, or pi."`
	JSON   bool   `help:"Emit JSON status to stdout."`
}

func (c *SetupCmd) Run() error {
	switch c.Target {
	case "claude-code":
		return setupClaudeCode(c.JSON)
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
		{"pi", setupPi},
	}
	var errs []error
	succeeded := 0
	for _, a := range agents {
		if err := a.fn(asJSON); err != nil {
			if !asJSON {
				fmt.Fprintf(os.Stderr, "  skipped: %s\n", err)
			} else {
				_ = emitJSON(os.Stdout, map[string]string{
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
// them: claude-code's bare-named skills are inside its plugin payload
// (embedded/harness/claude-code/skills/), and pi's are inside
// embedded/harness/pi/skills/. ensureAssets only copies what the build produced
// — the bare-name flip on a Claude reinstall is handled by this wholesale
// payload replacement (RemoveAll + CopyFS drops any stale things-execute/).
func ensureAssets(dest string) error {
	// Strip the embedded/ staging prefix while retaining the marketplace and
	// harness paths it references.
	assets, err := fs.Sub(embeddedAssets, "embedded")
	if err != nil {
		return fmt.Errorf("rooting embedded assets: %w", err)
	}
	if err := os.MkdirAll(dest, 0o755); err != nil {
		return fmt.Errorf("creating plugin directory: %w", err)
	}
	for _, sub := range []string{".claude-plugin", "harness/claude-code", "harness/pi"} {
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

// piExtensionsDir returns the pi auto-discovery install location for things's
// extension (~/.pi/agent/extensions/things). pi loads any subdir of
// ~/.pi/agent/extensions/ that has an index.ts and a package.json, so dropping
// the tree here registers it with no settings.json mutation.
func piExtensionsDir() (string, error) {
	home, err := os.UserHomeDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(home, ".pi", "agent", "extensions", "things"), nil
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
	// edited skills. Uninstall first so the install always lands the current
	// payload. A not-installed plugin is fine (runAllowingAbsent swallows it),
	// but any other uninstall failure is fatal: a silently-failed uninstall
	// leaves the stale cached payload — including a retired skill — and the
	// install then no-ops over it while setup reports success. Enabled state
	// survives.
	if err := runAllowingAbsent(exec.Command("claude", "plugin", "uninstall", "things@things", "--scope", "user", "-y"), "uninstall plugin"); err != nil {
		return err
	}
	if err := runAllowingAlready(exec.Command("claude", "plugin", "install", "things@things", "--scope", "user"), "install plugin"); err != nil {
		return err
	}
	if asJSON {
		return emitJSON(os.Stdout, map[string]string{"agent": "claude-code", "status": "ok"})
	}
	fmt.Fprintln(os.Stderr, "  done. Restart Claude Code to activate.")
	return nil
}

// setupPi materializes the embedded pi extension into
// ~/.pi/agent/extensions/things/ for auto-discovery. pi loads any subdir there
// with an index.ts + package.json, so this is a pure file copy — no `pi install`,
// no settings.json mutation. RemoveAll + os.CopyFS refreshes the dir on every run,
// dropping any stale file from a prior install. It's sourced straight from the
// embedded tree, without staging through installedPluginsDir.
func setupPi(asJSON bool) error {
	if !asJSON {
		fmt.Fprintln(os.Stderr, "==> pi")
	}
	if _, err := exec.LookPath("pi"); err != nil {
		return fmt.Errorf("pi CLI not found. Install it from https://pi.dev")
	}

	extDir, err := piExtensionsDir()
	if err != nil {
		return err
	}

	sub, err := fs.Sub(embeddedAssets, "embedded/harness/pi")
	if err != nil {
		return fmt.Errorf("rooting embedded pi extension: %w", err)
	}
	if err := os.RemoveAll(extDir); err != nil {
		return fmt.Errorf("removing old pi extension: %w", err)
	}
	if err := os.CopyFS(extDir, sub); err != nil {
		return fmt.Errorf("copying pi extension: %w", err)
	}

	// The embedded tree must ship the resolved skills with it: the CLI-backed
	// tree and the MCP-backed one the extension registers for a project on the
	// things MCP server. A binary built without the embed-assets prerequisite
	// would materialize a skills-less extension and the bundled discovery skills
	// would silently vanish — fail loudly instead, pointing at the build step
	// that stages them.
	for _, tree := range []string{"skills", "skills-mcp"} {
		skillsDir := filepath.Join(extDir, tree)
		entries, err := os.ReadDir(skillsDir)
		if err != nil || len(entries) == 0 {
			return fmt.Errorf("pi skills not materialized at %s — rebuild things with `mise run build` (the embed-assets prerequisite stages them)", skillsDir)
		}
	}

	if asJSON {
		return emitJSON(os.Stdout, map[string]string{
			"agent":     "pi",
			"status":    "ok",
			"extension": extDir,
		})
	}
	fmt.Fprintf(os.Stderr, "  installed extension into %s\n", extDir)
	fmt.Fprintln(os.Stderr, "  done. Restart pi to activate.")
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

func runAllowingAbsent(cmd *exec.Cmd, label string) error {
	out, err := cmd.CombinedOutput()
	if err == nil {
		return nil
	}
	lower := strings.ToLower(string(out))
	for _, marker := range []string{"not found", "not installed", "does not exist", "no such", "unknown plugin", "unknown marketplace"} {
		if strings.Contains(lower, marker) {
			return nil
		}
	}
	return fmt.Errorf("%s: %w: %s", label, err, strings.TrimSpace(string(out)))
}
