// Package config reads and writes the per-install sync config (config.json).
//
// The config names one or more sync remotes. Each remote has a filesystem- and
// state-map-safe name, a git URL, a branch, and an optional list of scope
// filters that narrow what gets exported to it. Parsing is strict: unknown JSON
// fields are rejected so the file does not silently rot as the schema evolves.
package config

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strings"

	"github.com/michaeldwan/things/internal/sync/syncfs"
)

// FileName is the active config file.
const FileName = "config.json"

// Config is the on-disk shape of config.json.
type Config struct {
	Remotes []Remote `json:"remotes"`
}

// Remote is one sync destination. Name is used in filesystem paths
// (sync-<name>.git) and as the key into sync-state.json's backends map, so it
// is constrained to a path-safe character set. Filters is an OR list; empty or
// nil means the remote receives everything (unfiltered).
type Remote struct {
	Name    string   `json:"name"`
	Remote  string   `json:"remote"`
	Branch  string   `json:"branch"`
	Filters []Filter `json:"filters,omitempty"`
}

// Filter narrows what a remote receives. Only the `scope` match type is
// recognized; a Filter with no recognized field set is rejected at load time.
type Filter struct {
	Scope string `json:"scope"`
}

// GitDir is the path to this remote's bare sync repo (sync-<name>.git) under the
// given config dir. Centralizes the sync-<name>.git convention documented on
// Name so setup and sync build the path one way.
func (r Remote) GitDir(configDir string) string {
	return filepath.Join(configDir, "sync-"+r.Name+".git")
}

// ScopeFilters returns the remote's scope match values as a flat slice — the OR
// list the export filter matches against. Empty when the remote is unfiltered.
func (r Remote) ScopeFilters() []string {
	if len(r.Filters) == 0 {
		return nil
	}
	scopes := make([]string, 0, len(r.Filters))
	for _, f := range r.Filters {
		if f.Scope != "" {
			scopes = append(scopes, f.Scope)
		}
	}
	return scopes
}

// nameRE constrains remote names to a path- and map-key-safe character set:
// alphanumerics and hyphens, non-empty.
var nameRE = regexp.MustCompile(`^[A-Za-z0-9-]+$`)

// allowedSchemes is the transport allowlist for a scheme:// git URL. Anything
// outside it (including git's remote-helper transports like ext:: and fd::) is
// rejected: `things sync setup <url>` hands the URL to `git ls-remote`, and a
// remote-helper transport runs an arbitrary command, so an agent tricked into
// running `sync setup 'ext::...'` would get code execution.
var allowedSchemes = map[string]bool{
	"ssh":   true,
	"https": true,
	"http":  true,
	"git":   true,
	"file":  true,
}

// validateTransport enforces the git-URL transport allowlist. The classification
// order matters:
//
//  1. `scheme://…` — the scheme (before `://`) must be in allowedSchemes; any
//     other scheme is rejected.
//  2. a `::` before the first `/` — a git remote-helper transport
//     (ext::, fd::, 9ext::, any `<name>::`) — rejected.
//  3. `[user@]host:path` — a scp-like ssh URL (single colon before the first
//     `/`) — allowed.
//  4. anything else — a bare local filesystem path — allowed.
//
// A leading-`-` URL with no scheme, `::`, or scp colon classifies as a bare
// path and reaches git; the `--` operand separator is the second layer that
// keeps it from being parsed as a flag. That separator now precedes the remote
// URL at every git call site that consumes it — CheckRemote's ls-remote,
// Engine.Pull's fetch, and Engine.Push's push — so the invariant holds across
// the whole sync engine, not just the setup probe.
func validateTransport(url string) error {
	if before, _, ok := strings.Cut(url, "://"); ok {
		scheme := strings.ToLower(before)
		if !allowedSchemes[scheme] {
			return fmt.Errorf("config: remote URL %q uses disallowed transport %q: allowed transports are file, git, http, https, ssh (plus scp-like host:path and local paths)", url, before)
		}
		return nil
	}
	// git treats any `::` before the first `/` as a remote-helper transport
	// (`<transport>::<address>`, which runs git-remote-<transport> — an arbitrary
	// command). Match git's own detection — the segment before the first `/` —
	// rather than a fixed transport-name grammar, so digit-first names like
	// `9ext::` are caught too. A `::` after the first `/` is part of a path.
	head, _, _ := strings.Cut(url, "/")
	if strings.Contains(head, "::") {
		return fmt.Errorf("config: remote URL %q uses a git remote-helper transport (<name>::), which is not allowed", url)
	}
	// scp-like `[user@]host:path` (single colon) or a bare local path — both are
	// legitimate git remotes, so both are allowed.
	return nil
}

// Validate checks a single remote's invariants: a path- and map-key-safe name,
// a non-empty URL, and a non-empty scope on every filter. It does not apply the
// branch default or check for name collisions across the config — those are
// Config.validate's job. Shared by Config.validate (per remote at load time)
// and by `sync setup` before it writes anything, so both reject the same inputs
// with the same messages.
func (r Remote) Validate() error {
	if !nameRE.MatchString(r.Name) {
		return fmt.Errorf("config: remote name %q invalid: use alphanumerics and hyphens only", r.Name)
	}
	if r.Remote == "" {
		return fmt.Errorf("config: remote %q: remote URL is required", r.Name)
	}
	if err := validateTransport(r.Remote); err != nil {
		return err
	}
	for _, f := range r.Filters {
		if f.Scope == "" {
			return fmt.Errorf("config: remote %q: filter has no recognized match type", r.Name)
		}
		// No pattern check: a scope filter's only wildcards are `*`/`?` (see
		// db.scopeGlobToMatch), so every non-empty scope is a valid literal-or-glob
		// — there is no malformed pattern to reject.
	}
	return nil
}

// ErrNotFound is returned by Load when config.json does not exist.
var ErrNotFound = errors.New("config: config.json not found")

// Load reads dir/config.json and validates it.
func Load(dir string) (*Config, error) {
	path := filepath.Join(dir, FileName)
	data, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		return nil, ErrNotFound
	}
	if err != nil {
		return nil, fmt.Errorf("config: read %s: %w", path, err)
	}
	return parse(data)
}

// parse decodes config.json strictly (unknown fields rejected, recursively
// through Remote and Filter) and validates the result.
func parse(data []byte) (*Config, error) {
	dec := json.NewDecoder(bytes.NewReader(data))
	dec.DisallowUnknownFields()
	var c Config
	if err := dec.Decode(&c); err != nil {
		return nil, fmt.Errorf("config: parse: %w", err)
	}
	if err := c.validate(); err != nil {
		return nil, err
	}
	return &c, nil
}

// validate checks invariants and applies defaults (branch → main) in place.
func (c *Config) validate() error {
	if len(c.Remotes) == 0 {
		return errors.New("config: at least one remote is required")
	}
	// Names are compared case-insensitively: the name becomes the sync-<name>.git
	// path, and on a case-insensitive filesystem (macOS APFS, Windows) two names
	// differing only in case would collide on one bare repo, so they are the same
	// remote. Matches indexOfRemote's lookup in the setup path.
	seen := make(map[string]bool, len(c.Remotes))
	for i := range c.Remotes {
		r := &c.Remotes[i]
		if err := r.Validate(); err != nil {
			return err
		}
		key := strings.ToLower(r.Name)
		if seen[key] {
			return fmt.Errorf("config: duplicate remote name %q", r.Name)
		}
		seen[key] = true
		if r.Branch == "" {
			r.Branch = "main"
		}
	}
	return nil
}

// Save writes config.json to dir, atomically (temp file + rename).
func (c *Config) Save(dir string) error {
	data, err := json.MarshalIndent(c, "", "  ")
	if err != nil {
		return fmt.Errorf("config: marshal: %w", err)
	}
	data = append(data, '\n')
	if err := syncfs.WriteAtomic(filepath.Join(dir, FileName), data); err != nil {
		return fmt.Errorf("config: save: %w", err)
	}
	return nil
}
