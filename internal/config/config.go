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
	"slices"
	"strings"

	"github.com/michaeldwan/things/internal/project"
)

// FileName is the config file's basename within the store directory.
const FileName = "config.json"

// Config is the on-disk shape of config.json.
type Config struct {
	Models  Models                   `json:"models,omitzero"`
	Hooks   Hooks                    `json:"hooks,omitzero"`
	Harness map[string]HarnessConfig `json:"harness,omitempty"`

	// Owner is the first segment of the server's /{owner}/{project}/ paths.
	// Unset means $USER (see ResolveOwner).
	Owner string `json:"owner,omitempty"`
	// Projects maps a project name, the second path segment, to the typed scope
	// ids (kind:value, as stored on things) the project covers.
	Projects map[string][]string `json:"projects,omitempty"`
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
	if err := c.validateProjects(); err != nil {
		return nil, fmt.Errorf("config: %w", err)
	}
	return &c, nil
}

// reservedOwners are owner names the server cannot route to: /api/... is the
// dashboard's JSON API, and _ is held for server-wide routes.
var reservedOwners = []string{"api", "_"}

// ResolveOwner returns the configured owner, or user (the caller passes $USER)
// when none is configured. It fails when the result can't be a path segment,
// so a server never starts with an owner no request can name.
func (c Config) ResolveOwner(user string) (string, error) {
	if c.Owner != "" {
		return c.Owner, nil // validated at parse
	}
	if err := validateOwner(user); err != nil {
		return "", fmt.Errorf("config: owner is unset and $USER (%q) %w; set \"owner\" in config.json", user, err)
	}
	return user, nil
}

func (c Config) validateProjects() error {
	if c.Owner != "" {
		if err := validateOwner(c.Owner); err != nil {
			return fmt.Errorf("owner %q %w", c.Owner, err)
		}
	}
	names := make([]string, 0, len(c.Projects))
	for name := range c.Projects {
		names = append(names, name)
	}
	slices.Sort(names)
	for _, name := range names {
		if err := validateSegment(name); err != nil {
			return fmt.Errorf("projects: name %q %w", name, err)
		}
		scopes := c.Projects[name]
		if len(scopes) == 0 {
			return fmt.Errorf("projects.%s: needs at least one scope id", name)
		}
		for _, id := range scopes {
			if s, ok := project.ParseID(id); !ok || s.Value == "" {
				return fmt.Errorf("projects.%s: %q is not a scope id (want kind:value, e.g. git:github.com/owner/repo or project:name)", name, id)
			}
		}
	}
	return nil
}

func validateOwner(owner string) error {
	if err := validateSegment(owner); err != nil {
		return err
	}
	if slices.Contains(reservedOwners, owner) {
		return fmt.Errorf("is reserved (reserved owners: %s)", strings.Join(reservedOwners, ", "))
	}
	return nil
}

// validateSegment reports whether name can stand as one URL path segment
// verbatim: letters, digits, '.', '_' and '-', and not "." or "..".
func validateSegment(name string) error {
	switch name {
	case "":
		return errors.New("is empty")
	case ".", "..":
		return errors.New("is not a usable path segment")
	}
	for _, r := range name {
		ok := r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z' || r >= '0' && r <= '9' || r == '.' || r == '_' || r == '-'
		if !ok {
			return fmt.Errorf("contains %q (use letters, digits, '.', '_' and '-')", r)
		}
	}
	return nil
}
