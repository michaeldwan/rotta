// Package config reads and writes the per-install config file (config.json)
// that lives beside the database in the store directory.
//
// It has no settings yet: the struct is empty and round-trips a blank file. The
// read/write plumbing is in place so settings can be added as the tool grows.
// Parsing is strict — unknown JSON fields are rejected so the file does not
// silently rot as the schema grows.
package config

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
)

// FileName is the config file's basename within the store directory.
const FileName = "config.json"

// Config is the on-disk shape of config.json. It has no fields yet; settings
// get added here as the tool grows.
type Config struct{}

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

// parse decodes config.json strictly — unknown fields are rejected.
func parse(data []byte) (*Config, error) {
	dec := json.NewDecoder(bytes.NewReader(data))
	dec.DisallowUnknownFields()
	var c Config
	if err := dec.Decode(&c); err != nil {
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
