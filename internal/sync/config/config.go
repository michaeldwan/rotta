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
	seen := make(map[string]bool, len(c.Remotes))
	for i := range c.Remotes {
		r := &c.Remotes[i]
		if !nameRE.MatchString(r.Name) {
			return fmt.Errorf("config: remote name %q invalid: use alphanumerics and hyphens only", r.Name)
		}
		if seen[r.Name] {
			return fmt.Errorf("config: duplicate remote name %q", r.Name)
		}
		seen[r.Name] = true
		if r.Remote == "" {
			return fmt.Errorf("config: remote %q: remote URL is required", r.Name)
		}
		if r.Branch == "" {
			r.Branch = "main"
		}
		for _, f := range r.Filters {
			if f.Scope == "" {
				return fmt.Errorf("config: remote %q: filter has no recognized match type", r.Name)
			}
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
