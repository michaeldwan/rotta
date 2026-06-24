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
// cmd/things/embedded/ by the `embed-assets` mise task — .claude-plugin/,
// harness/claude-code/ (with its bare-named skills), harness/opencode/src/plugin.ts,
// harness/pi/ (package.json + index.ts + the resolved skills tree), and a
// Codex marketplace root (codex/.agents/plugins/marketplace.json +
// codex/plugins/things/) — plus opencode's things-prefixed skills at
// embedded/skills/, before `go build` embeds it. Mirrors how internal/web
// embeds the mise-built SPA from the web package
// (webassets). all: pulls in dotfiles like .claude-plugin. Only embedded/.gitkeep
// is committed; the rest is gitignored.
//
//go:embed all:embedded
var embeddedAssets embed.FS

type SetupCmd struct {
	Target string `arg:"" enum:"all,claude-code,opencode,pi,codex" help:"Which agent to set up: all, claude-code, opencode, pi, or codex."`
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
	case "codex":
		return setupCodex(c.JSON)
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
		{"codex", setupCodex},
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
// them: claude-code's bare-named skills are inside its plugin payload
// (embedded/harness/claude-code/skills/), opencode's things-prefixed skills
// are at embedded/skills/, pi's are inside embedded/harness/pi/skills/, and
// codex's are inside embedded/codex/plugins/things/skills/. ensureAssets only
// copies what the build produced — the bare-name flip on a Claude reinstall is
// handled by this wholesale payload replacement (RemoveAll + CopyFS drops any
// stale things-execute/).
func ensureAssets(dest string) error {
	// Strip the embedded/ staging prefix so the subtree matches the staged
	// layout: skills/, .claude-plugin/, harness/, and codex/ at the root. Codex
	// gets a clean marketplace subtree so its plugin manager never
	// mistakes Claude's .claude-plugin marketplace for the Codex payload.
	assets, err := fs.Sub(embeddedAssets, "embedded")
	if err != nil {
		return fmt.Errorf("rooting embedded assets: %w", err)
	}
	if err := os.MkdirAll(dest, 0o755); err != nil {
		return fmt.Errorf("creating plugin directory: %w", err)
	}
	for _, sub := range []string{".claude-plugin", "harness", "skills", "codex"} {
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

// setupPi materializes the embedded pi extension into
// ~/.pi/agent/extensions/things/ for auto-discovery. pi loads any subdir there
// with an index.ts + package.json, so this is a pure file copy — no `pi install`,
// no settings.json mutation. RemoveAll + os.CopyFS refreshes the dir on every run,
// dropping any stale file from a prior install. Mirrors installOpencode's
// copy-to-config shape, sourced straight from the embedded tree (no two-hop
// staging through installedPluginsDir — that's only for the shared plugins dir).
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

	// The embedded tree must ship the resolved skills with it. A binary built
	// without the embed-assets prerequisite would materialize a skills-less
	// extension and the bundled discovery skills would silently vanish — fail
	// loudly instead, pointing at the build step that stages them.
	skillsDir := filepath.Join(extDir, "skills")
	entries, err := os.ReadDir(skillsDir)
	if err != nil || len(entries) == 0 {
		return fmt.Errorf("pi skills not materialized at %s — rebuild things with `mise run build` (the embed-assets prerequisite stages them)", skillsDir)
	}

	// TEMPORARY one-shot migration (remove on/after 2026-06-26, tracked by things
	// 01kvs660hkeb4661gns9zt8ys1): clean up stale things-owned entries in
	// ~/.pi/agent/settings.json packages[] left by the pre-extensions/ pi setup,
	// which recorded the extension as a packages[] source. The new setup
	// materializes into extensions/ and never touches settings.json, so those
	// entries are now dead. Non-fatal: a migration failure must not abort setup.
	if err := migrateRemoveStalePiPackages(asJSON); err != nil && !asJSON {
		fmt.Fprintf(os.Stderr, "  warning: could not migrate stale pi packages: %s\n", err)
	}

	if asJSON {
		return json.NewEncoder(os.Stdout).Encode(map[string]string{
			"agent":     "pi",
			"status":    "ok",
			"extension": extDir,
		})
	}
	fmt.Fprintf(os.Stderr, "  installed extension into %s\n", extDir)
	fmt.Fprintln(os.Stderr, "  done. Restart pi to activate.")
	return nil
}

// TEMPORARY one-shot migration (remove on/after 2026-06-26, tracked by things
// 01kvs660hkeb4661gns9zt8ys1): strip stale things-owned entries from
// ~/.pi/agent/settings.json packages[]. The pre-extensions/ pi setup ran
// `pi install` and recorded the extension as a packages[] source; the new setup
// materializes into extensions/ for auto-discovery and never writes settings.json,
// so machines that ran the old mechanism still carry dead things entries.
//
// It unmarshals into a map[string]any so every unrelated setting's VALUE survives,
// rewrites packages[] with the stale entries dropped, and writes the file back
// directly — no `pi remove` subprocess. The map round-trip reorders top-level keys
// (encoding/json sorts map keys) and reformats numbers via float64; that cosmetic
// churn is acceptable for a machine-managed file touched once. An entry is
// things-owned when it resolves (relative
// against the settings dir, absolute as-is, scheme sources like github:/https:
// skipped) to a path ending in /harness/pi or /plugins/pi; an existing dir must
// also carry package.json name "pi-things" as a safety marker, while a gone dir
// (deleted worktree) is stale on the suffix match alone. A missing settings file or
// no matches is a no-op — the file is not rewritten.
func migrateRemoveStalePiPackages(asJSON bool) error {
	settingsPath, err := piSettingsPath()
	if err != nil {
		return err
	}
	data, err := os.ReadFile(settingsPath)
	if err != nil {
		if os.IsNotExist(err) {
			return nil
		}
		return fmt.Errorf("reading %s: %w", settingsPath, err)
	}

	var settings map[string]any
	if err := json.Unmarshal(data, &settings); err != nil {
		return fmt.Errorf("parsing %s: %w", settingsPath, err)
	}
	raw, ok := settings["packages"].([]any)
	if !ok {
		return nil
	}

	settingsDir := filepath.Dir(settingsPath)
	kept := make([]any, 0, len(raw))
	var removed []string
	for _, entry := range raw {
		src, ok := entry.(string)
		if !ok || !isStaleThingsPiEntry(src, settingsDir) {
			kept = append(kept, entry)
			continue
		}
		removed = append(removed, src)
	}
	if len(removed) == 0 {
		return nil
	}

	settings["packages"] = kept
	out, err := json.MarshalIndent(settings, "", "  ")
	if err != nil {
		return fmt.Errorf("encoding %s: %w", settingsPath, err)
	}
	out = append(out, '\n')
	if err := os.WriteFile(settingsPath, out, 0o644); err != nil {
		return fmt.Errorf("writing %s: %w", settingsPath, err)
	}
	if !asJSON {
		for _, src := range removed {
			fmt.Fprintf(os.Stderr, "  removed stale pi package %s\n", src)
		}
	}
	return nil
}

// isStaleThingsPiEntry reports whether a packages[] source is a dead things-owned
// pi install. Scheme sources (github:, https:, npm:) are pi's to manage and never
// match. The resolved path must end in /harness/pi (current layout) or /plugins/pi
// (pre-rename); an existing dir must also carry package.json name "pi-things" so an
// unrelated user dir is never touched, while a missing dir is stale by definition.
func isStaleThingsPiEntry(src, settingsDir string) bool {
	if isPiSchemeSource(src) {
		return false
	}
	resolved := piSourcePath(src, settingsDir)
	if !isThingsOwnedPiPath(resolved) {
		return false
	}
	// Marker gate: an existing candidate must be verifiably ours. A missing dir
	// (deleted worktree) proceeds on the suffix match alone.
	if fileExists(resolved) && !thingsOwnedPiPackage(resolved) {
		return false
	}
	return true
}

// piSettingsPath returns the path to the user's global pi settings file
// (~/.pi/agent/settings.json), where packages[] extension sources are stored.
func piSettingsPath() (string, error) {
	home, err := os.UserHomeDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(home, ".pi", "agent", "settings.json"), nil
}

// piSourcePath resolves a local-path pi source to an absolute path. Absolute
// sources are cleaned as-is; relative sources (the form pi stores, relativized
// against the settings dir) join against settingsDir.
func piSourcePath(src, settingsDir string) string {
	if filepath.IsAbs(src) {
		return filepath.Clean(src)
	}
	return filepath.Join(settingsDir, src)
}

// isThingsOwnedPiPath reports whether an absolute path is a things-owned pi
// package location: the current harness/pi layout or the pre-rename plugins/pi
// layout. The leading slash in each suffix (resolved is always absolute) keeps a
// directory like "barharness/pi" from matching.
func isThingsOwnedPiPath(p string) bool {
	p = filepath.Clean(p)
	return strings.HasSuffix(p, "/harness/pi") || strings.HasSuffix(p, "/plugins/pi")
}

// isPiSchemeSource reports whether a pi packages[] source is a URI-scheme source
// like "github:user/repo" or "https://..." rather than a filesystem path. things
// setup only ever registered local paths, so scheme sources are pi's/npm's to
// manage, not ours to prune.
func isPiSchemeSource(src string) bool {
	// A scheme is a leading run of URI scheme chars followed by ':'. Require at
	// least two chars so a Windows drive letter ("C:\\...") isn't mistaken for
	// one — pi packages[] are POSIX paths, but the guard keeps the check honest.
	i := strings.IndexByte(src, ':')
	if i < 2 {
		return false
	}
	for _, r := range src[:i] {
		if !((r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '+' || r == '-' || r == '.') {
			return false
		}
	}
	return true
}

// thingsOwnedPiPackage reports whether the package at resolved is things's pi
// package, by reading its package.json "name" field. It returns false when the
// dir or package.json is missing/unreadable or the name is not "pi-things". Used
// as a marker gate before removing an EXISTING stale source dir: an unrelated user
// directory that happens to end in /harness/pi or /plugins/pi is never pruned.
func thingsOwnedPiPackage(resolved string) bool {
	data, err := os.ReadFile(filepath.Join(resolved, "package.json"))
	if err != nil {
		return false
	}
	var pkg struct {
		Name string `json:"name"`
	}
	if err := json.Unmarshal(data, &pkg); err != nil {
		return false
	}
	return pkg.Name == "pi-things"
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

func setupCodex(asJSON bool) error {
	if !asJSON {
		fmt.Fprintln(os.Stderr, "==> codex")
	}
	if _, err := exec.LookPath("codex"); err != nil {
		return fmt.Errorf("codex CLI not found. Install Codex first")
	}

	assetRoot, err := installedPluginsDir()
	if err != nil {
		return err
	}
	if err := ensureAssets(assetRoot); err != nil {
		return err
	}

	codexRoot := filepath.Join(assetRoot, "codex")
	pluginDir := filepath.Join(codexRoot, "plugins", "things")
	if err := validateCodexPluginPayload(pluginDir); err != nil {
		return err
	}

	// Codex keys marketplaces by name. A prior setup may have registered the
	// shared things asset root, where Codex can discover Claude's .claude-plugin
	// marketplace first. Remove the installed plugin and marketplace entry before
	// adding the clean Codex-only root so setup always refreshes the source path.
	if err := runAllowingAbsent(exec.Command("codex", "plugin", "remove", "things@things"), "remove plugin"); err != nil {
		return err
	}
	if err := runAllowingAbsent(exec.Command("codex", "plugin", "marketplace", "remove", "things"), "remove marketplace"); err != nil {
		return err
	}
	if !asJSON {
		fmt.Fprintf(os.Stderr, "  adding marketplace from %s\n", codexRoot)
	}
	if err := runAllowingAlready(exec.Command("codex", "plugin", "marketplace", "add", codexRoot), "add marketplace"); err != nil {
		return err
	}

	if !asJSON {
		fmt.Fprintln(os.Stderr, "  installing plugin")
	}
	if err := runAllowingAlready(exec.Command("codex", "plugin", "add", "things@things"), "install plugin"); err != nil {
		return err
	}

	if asJSON {
		return json.NewEncoder(os.Stdout).Encode(map[string]string{
			"agent":  "codex",
			"status": "ok",
			"plugin": pluginDir,
		})
	}
	fmt.Fprintf(os.Stderr, "  installed plugin from %s\n", pluginDir)
	fmt.Fprintln(os.Stderr, "  done. Start a new Codex thread to activate.")
	return nil
}

type codexPluginManifest struct {
	Name        string `json:"name"`
	Version     string `json:"version"`
	Description string `json:"description"`
	Author      struct {
		Name string `json:"name"`
	} `json:"author"`
	Skills    string          `json:"skills"`
	Hooks     json.RawMessage `json:"hooks"`
	Interface struct {
		DisplayName      string   `json:"displayName"`
		ShortDescription string   `json:"shortDescription"`
		LongDescription  string   `json:"longDescription"`
		DeveloperName    string   `json:"developerName"`
		Category         string   `json:"category"`
		Capabilities     []string `json:"capabilities"`
	} `json:"interface"`
}

type codexHooksConfig struct {
	Hooks map[string][]struct {
		Matcher string `json:"matcher"`
		Hooks   []struct {
			Type          string `json:"type"`
			Command       string `json:"command"`
			StatusMessage string `json:"statusMessage"`
		} `json:"hooks"`
	} `json:"hooks"`
}

func validateCodexPluginPayload(pluginDir string) error {
	for _, rel := range []string{
		filepath.Join(".codex-plugin", "plugin.json"),
		"hooks.json",
		filepath.Join("skills", "things-execute", "SKILL.md"),
	} {
		if !fileExists(filepath.Join(pluginDir, rel)) {
			return fmt.Errorf("codex plugin asset missing at %s", filepath.Join(pluginDir, rel))
		}
	}

	if err := validateCodexPluginManifest(filepath.Join(pluginDir, ".codex-plugin", "plugin.json")); err != nil {
		return err
	}
	if err := validateCodexHooks(filepath.Join(pluginDir, "hooks.json")); err != nil {
		return err
	}
	return nil
}

func validateCodexPluginManifest(path string) error {
	data, err := os.ReadFile(path)
	if err != nil {
		return fmt.Errorf("reading codex plugin manifest: %w", err)
	}
	var manifest codexPluginManifest
	if err := json.Unmarshal(data, &manifest); err != nil {
		return fmt.Errorf("parsing codex plugin manifest: %w", err)
	}
	if len(manifest.Hooks) > 0 {
		return fmt.Errorf("codex plugin manifest %s must not declare hooks; hooks live in root hooks.json", path)
	}
	missing := []string{}
	if manifest.Name == "" {
		missing = append(missing, "name")
	}
	if manifest.Version == "" {
		missing = append(missing, "version")
	}
	if manifest.Description == "" {
		missing = append(missing, "description")
	}
	if manifest.Author.Name == "" {
		missing = append(missing, "author.name")
	}
	if manifest.Skills != "./skills/" {
		return fmt.Errorf("codex plugin manifest skills must be ./skills/, got %q", manifest.Skills)
	}
	if manifest.Interface.DisplayName == "" {
		missing = append(missing, "interface.displayName")
	}
	if manifest.Interface.ShortDescription == "" {
		missing = append(missing, "interface.shortDescription")
	}
	if manifest.Interface.LongDescription == "" {
		missing = append(missing, "interface.longDescription")
	}
	if manifest.Interface.DeveloperName == "" {
		missing = append(missing, "interface.developerName")
	}
	if manifest.Interface.Category == "" {
		missing = append(missing, "interface.category")
	}
	if len(manifest.Interface.Capabilities) == 0 {
		missing = append(missing, "interface.capabilities")
	}
	if len(missing) > 0 {
		return fmt.Errorf("codex plugin manifest missing required fields: %s", strings.Join(missing, ", "))
	}
	return nil
}

func validateCodexHooks(path string) error {
	data, err := os.ReadFile(path)
	if err != nil {
		return fmt.Errorf("reading codex hooks: %w", err)
	}
	var config codexHooksConfig
	if err := json.Unmarshal(data, &config); err != nil {
		return fmt.Errorf("parsing codex hooks: %w", err)
	}
	entries := config.Hooks["SessionStart"]
	if len(config.Hooks) != 1 || len(entries) != 1 {
		return fmt.Errorf("codex hooks must define exactly one SessionStart entry")
	}
	entry := entries[0]
	if entry.Matcher != "" {
		return fmt.Errorf("codex SessionStart matcher must be empty")
	}
	if len(entry.Hooks) != 1 {
		return fmt.Errorf("codex SessionStart must define exactly one hook")
	}
	hook := entry.Hooks[0]
	if hook.Type != "command" || hook.Command != "things prime" {
		return fmt.Errorf("codex SessionStart hook must run command %q", "things prime")
	}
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

func fileExists(p string) bool {
	_, err := os.Stat(p)
	return err == nil
}
