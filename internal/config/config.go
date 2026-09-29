// Package config reads the per-install config file (config.json)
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

// Load reads and validates the config file.
func Load(path string) (*Config, error) {
	data, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		return nil, ErrNotFound
	}
	if err != nil {
		return nil, fmt.Errorf("config: read %s: %w", path, err)
	}
	return parse(data)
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
