package main

import (
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
)

type SetupCmd struct {
	Target string `arg:"" enum:"all,claude-code,opencode" help:"Which agent to set up: all, claude-code, or opencode."`
	JSON   bool   `help:"Emit JSON status to stdout."`
}

func (c *SetupCmd) Run() error {
	switch c.Target {
	case "claude-code":
		return setupClaudeCode(c.JSON)
	case "opencode":
		return setupOpencode(c.JSON)
	case "all":
		if err := setupClaudeCode(c.JSON); err != nil {
			return err
		}
		return setupOpencode(c.JSON)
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

// ensureAssets returns the installed plugins root, populating it from a source
// repo on first run.
func ensureAssets() (string, error) {
	dest, err := installedPluginsDir()
	if err != nil {
		return "", err
	}
	if fileExists(filepath.Join(dest, ".claude-plugin", "marketplace.json")) {
		return dest, nil
	}
	src, err := findRepoAssets()
	if err != nil {
		return "", fmt.Errorf("plugin assets not found at %s. Run `things setup` from the agent-tasks repo to populate them", dest)
	}
	for _, sub := range []string{".claude-plugin", "plugins"} {
		if err := os.CopyFS(filepath.Join(dest, sub), os.DirFS(filepath.Join(src, sub))); err != nil {
			return "", err
		}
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
	if !asJSON {
		fmt.Fprintln(os.Stderr, "  installing plugin")
	}
	if err := runAllowingAlready(exec.Command("claude", "plugin", "install", "things@things", "--scope", "user"), "install plugin"); err != nil {
		return err
	}
	if asJSON {
		return json.NewEncoder(os.Stdout).Encode(map[string]string{"agent": "claude-code", "status": "ok"})
	}
	fmt.Fprintln(os.Stderr, "  done. Restart Claude Code to activate.")
	return nil
}

func setupOpencode(asJSON bool) error {
	if !asJSON {
		fmt.Fprintln(os.Stderr, "==> opencode")
	}
	root, err := ensureAssets()
	if err != nil {
		return err
	}
	source := filepath.Join(root, "plugins", "opencode", "src", "plugin.ts")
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
	if err := os.Symlink(source, link); err != nil {
		return err
	}
	if asJSON {
		return json.NewEncoder(os.Stdout).Encode(map[string]string{
			"agent":   "opencode",
			"status":  "ok",
			"symlink": link,
			"target":  source,
		})
	}
	fmt.Fprintf(os.Stderr, "  symlinked %s -> %s\n", link, source)
	fmt.Fprintln(os.Stderr, "  done. Restart opencode to activate.")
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
	return fmt.Errorf("%s: %s", label, strings.TrimSpace(string(out)))
}

func fileExists(p string) bool {
	_, err := os.Stat(p)
	return err == nil
}
