// Package config reads and writes the per-install sync config (config.json).
//
// The config names one or more sync remotes. Each remote has a filesystem- and
// state-map-safe name, a git URL, a branch, and an optional list of scope
// filters that narrow what gets exported to it. Parsing is strict: unknown JSON
// fields are rejected so the file does not silently rot as the schema evolves.
//
// On first load, a legacy config.toml is auto-migrated to config.json as a
// single "default" remote; the .toml is left in place as a backup and ignored
// thereafter.
package config

import (
	"bufio"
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

const (
	// FileName is the active config file.
	FileName = "config.json"
	// LegacyFileName is the pre-JSON config, migrated on first load.
	LegacyFileName = "config.toml"
)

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

// ErrNotFound is returned by Load when neither config.json nor a migratable
// config.toml exists.
var ErrNotFound = errors.New("config: config.json not found")

// Load reads dir/config.json and validates it. If config.json is absent but a
// legacy config.toml exists, it is migrated to config.json first and the
// migrated config returned.
func Load(dir string) (*Config, error) {
	path := filepath.Join(dir, FileName)
	data, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		migrated, mErr := migrateLegacy(dir)
		if mErr != nil {
			return nil, mErr
		}
		if migrated == nil {
			return nil, ErrNotFound
		}
		return migrated, nil
	}
	if err != nil {
		return nil, fmt.Errorf("config: read %s: %w", path, err)
	}
	return parse(data)
}

// MigrateLegacyIfNeeded converts a legacy config.toml to config.json when
// config.json is absent, so the rest of the program only ever sees config.json
// — notably `sync setup`'s existence check, which stats config.json alone.
// Called once at CLI boot. A no-op when config.json already exists or when
// there is no config.toml to migrate (sync simply isn't configured yet).
func MigrateLegacyIfNeeded(dir string) error {
	if _, err := os.Stat(filepath.Join(dir, FileName)); err == nil {
		return nil
	} else if !errors.Is(err, os.ErrNotExist) {
		return fmt.Errorf("config: stat %s: %w", FileName, err)
	}
	_, err := migrateLegacy(dir) // (nil, nil) when there is no config.toml
	return err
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

// migrateLegacy converts a legacy config.toml into config.json when config.json
// is absent. Returns (nil, nil) when there is no config.toml to migrate. The
// config.toml is left in place as a backup; once config.json exists it is
// ignored.
func migrateLegacy(dir string) (*Config, error) {
	remote, branch, err := loadLegacyTOML(dir)
	if errors.Is(err, ErrNotFound) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	c := &Config{Remotes: []Remote{{Name: "default", Remote: remote, Branch: branch}}}
	if err := c.validate(); err != nil {
		return nil, err
	}
	if err := c.Save(dir); err != nil {
		return nil, fmt.Errorf("config: migrate config.toml: %w", err)
	}
	return c, nil
}

// loadLegacyTOML reads the remote and branch from a legacy config.toml. Backend
// was always "git" in the legacy format and is dropped. Returns ErrNotFound if
// no config.toml exists.
func loadLegacyTOML(dir string) (remote, branch string, err error) {
	path := filepath.Join(dir, LegacyFileName)
	f, err := os.Open(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return "", "", ErrNotFound
		}
		return "", "", fmt.Errorf("config: open %s: %w", path, err)
	}
	defer f.Close()

	scanner := bufio.NewScanner(f)
	section := ""
	lineNo := 0
	for scanner.Scan() {
		lineNo++
		line := strings.TrimSpace(scanner.Text())
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		if strings.HasPrefix(line, "[") && strings.HasSuffix(line, "]") {
			section = strings.TrimSpace(line[1 : len(line)-1])
			continue
		}
		rawKey, rawVal, found := strings.Cut(line, "=")
		if !found {
			return "", "", fmt.Errorf("config: line %d: no '='", lineNo)
		}
		if section != "sync" {
			return "", "", fmt.Errorf("config: line %d: unknown section [%s]", lineNo, section)
		}
		key := strings.TrimSpace(rawKey)
		val := strings.Trim(strings.TrimSpace(rawVal), `"`)
		switch key {
		case "remote":
			remote = val
		case "branch":
			branch = val
		case "backend":
			// Legacy v1 only ever supported git; drop it.
		default:
			return "", "", fmt.Errorf("config: line %d: unknown key %q under [sync]", lineNo, key)
		}
	}
	if err := scanner.Err(); err != nil {
		return "", "", fmt.Errorf("config: scan: %w", err)
	}
	if remote == "" {
		return "", "", errors.New("config: [sync].remote is required")
	}
	if branch == "" {
		branch = "main"
	}
	return remote, branch, nil
}
