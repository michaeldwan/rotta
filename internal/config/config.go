// Package config reads and writes the per-install config file (config.json)
// that lives beside the database in the store directory.
//
// Parsing is strict — unknown JSON fields are rejected so the file does not
// silently rot as the schema grows.
package config

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"strings"
)

// FileName is the config file's basename within the store directory.
const FileName = "config.json"

// Config is the on-disk shape of config.json.
type Config struct {
	Models  Models                   `json:"models,omitzero"`
	Hooks   Hooks                    `json:"hooks,omitzero"`
	Harness map[string]HarnessConfig `json:"harness,omitempty"`
}

// Models maps execution tiers to model IDs. A nil field is unset; a non-nil
// field set to an empty string is an explicit empty value.
type Models struct {
	Small    *string `json:"small,omitempty"`
	Standard *string `json:"standard,omitempty"`
	Large    *string `json:"large,omitempty"`
}

// Hooks contains prompts fired at execution checkpoints. A nil field is unset;
// a non-nil field set to an empty string is an explicit empty value.
type Hooks struct {
	AfterTask *string `json:"after_task,omitempty"`
	AfterRun  *string `json:"after_run,omitempty"`
}

// HarnessConfig contains per-harness overrides.
type HarnessConfig struct {
	Models Models `json:"models,omitzero"`
	Hooks  Hooks  `json:"hooks,omitzero"`
}

// Resolved contains the global config merged with one harness's overrides.
type Resolved struct {
	Models Models
	Hooks  Hooks
}

// Resolve merges the named harness's overrides over the global values, one key
// at a time. Unset override keys retain their global value.
func (c Config) Resolve(harness string) Resolved {
	resolved := Resolved{
		Models: c.Models,
		Hooks:  c.Hooks,
	}
	override, ok := c.Harness[harness]
	if !ok {
		return resolved
	}

	if override.Models.Small != nil {
		resolved.Models.Small = override.Models.Small
	}
	if override.Models.Standard != nil {
		resolved.Models.Standard = override.Models.Standard
	}
	if override.Models.Large != nil {
		resolved.Models.Large = override.Models.Large
	}
	if override.Hooks.AfterTask != nil {
		resolved.Hooks.AfterTask = override.Hooks.AfterTask
	}
	if override.Hooks.AfterRun != nil {
		resolved.Hooks.AfterRun = override.Hooks.AfterRun
	}
	return resolved
}

// ErrNotFound is returned by Load when config.json does not exist.
var ErrNotFound = errors.New("config: config.json not found")

// Load reads and validates the config file. An exact retired sync-only config
// is migrated to the empty current shape before it is returned.
func Load(path string) (*Config, error) {
	data, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		return nil, ErrNotFound
	}
	if err != nil {
		return nil, fmt.Errorf("config: read %s: %w", path, err)
	}
	if isRetiredSyncConfig(data) {
		cfg := &Config{}
		if err := cfg.Save(path); err != nil {
			return nil, fmt.Errorf("config: migrate retired sync config: %w", err)
		}
		return cfg, nil
	}
	return parse(data)
}

type retiredSyncConfig struct {
	Remotes []retiredSyncRemote `json:"remotes"`
}

type retiredSyncRemote struct {
	Name    string              `json:"name"`
	Remote  string              `json:"remote"`
	Branch  string              `json:"branch"`
	Filters []retiredSyncFilter `json:"filters,omitempty"`
}

type retiredSyncFilter struct {
	Scope string `json:"scope"`
}

var retiredSyncNameRE = regexp.MustCompile(`^[A-Za-z0-9-]+$`)

var retiredSyncSchemes = map[string]bool{
	"file":  true,
	"git":   true,
	"http":  true,
	"https": true,
	"ssh":   true,
}

// isRetiredSyncConfig recognizes only a config accepted by the strict schema
// sync used when it was removed. Anything malformed stays on the current strict
// parser, so Load reports the error without replacing the file.
func isRetiredSyncConfig(data []byte) bool {
	dec := json.NewDecoder(bytes.NewReader(data))
	dec.DisallowUnknownFields()
	var retired retiredSyncConfig
	if err := dec.Decode(&retired); err != nil {
		return false
	}
	var trailing any
	if err := dec.Decode(&trailing); !errors.Is(err, io.EOF) {
		return false
	}
	if len(retired.Remotes) == 0 {
		return false
	}

	seen := make(map[string]bool, len(retired.Remotes))
	for _, remote := range retired.Remotes {
		if !retiredSyncNameRE.MatchString(remote.Name) || remote.Remote == "" || !validRetiredSyncTransport(remote.Remote) {
			return false
		}
		name := strings.ToLower(remote.Name)
		if seen[name] {
			return false
		}
		seen[name] = true
		for _, filter := range remote.Filters {
			if filter.Scope == "" {
				return false
			}
		}
	}
	return true
}

func validRetiredSyncTransport(remote string) bool {
	if scheme, _, ok := strings.Cut(remote, "://"); ok {
		return retiredSyncSchemes[strings.ToLower(scheme)]
	}
	head, _, _ := strings.Cut(remote, "/")
	return !strings.Contains(head, "::")
}

// parse decodes exactly one config.json value. Unknown fields and trailing JSON
// values are rejected.
func parse(data []byte) (*Config, error) {
	dec := json.NewDecoder(bytes.NewReader(data))
	dec.DisallowUnknownFields()
	var c Config
	if err := dec.Decode(&c); err != nil {
		return nil, fmt.Errorf("config: parse: %w", err)
	}
	var trailing any
	if err := dec.Decode(&trailing); !errors.Is(err, io.EOF) {
		if err == nil {
			err = errors.New("trailing JSON value")
		}
		return nil, fmt.Errorf("config: parse: %w", err)
	}
	return &c, nil
}

// Save writes the config atomically (temp file + rename), so a crash mid-write
// leaves any previous file intact.
func (c *Config) Save(path string) error {
	data, err := json.MarshalIndent(c, "", "  ")
	if err != nil {
		return fmt.Errorf("config: marshal: %w", err)
	}
	data = append(data, '\n')
	if err := writeAtomic(path, data); err != nil {
		return fmt.Errorf("config: save: %w", err)
	}
	return nil
}

// writeAtomic writes data to path via a temp file in the same directory that is
// renamed over path. The temp file is removed on every failure path so a botched
// write never leaves a stray *.tmp-* file behind.
func writeAtomic(path string, data []byte) error {
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return fmt.Errorf("mkdir %s: %w", dir, err)
	}
	tmp, err := os.CreateTemp(dir, filepath.Base(path)+".tmp-*")
	if err != nil {
		return fmt.Errorf("temp file: %w", err)
	}
	tmpPath := tmp.Name()
	if _, err := tmp.Write(data); err != nil {
		tmp.Close()
		os.Remove(tmpPath)
		return fmt.Errorf("write %s: %w", tmpPath, err)
	}
	if err := tmp.Close(); err != nil {
		os.Remove(tmpPath)
		return fmt.Errorf("close %s: %w", tmpPath, err)
	}
	if err := os.Rename(tmpPath, path); err != nil {
		os.Remove(tmpPath)
		return fmt.Errorf("rename %s: %w", tmpPath, err)
	}
	return nil
}
