// Package config reads and writes the per-install sync config (config.toml).
//
// The config file is intentionally tiny and hand-parsed: we only support the
// keys this v1 needs and have no third-party TOML dep. Strict parsing rejects
// unknown keys so the file does not silently rot as the schema evolves.
package config

import (
	"bufio"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
)

const FileName = "config.toml"

// Config is the on-disk shape of config.toml.
type Config struct {
	Backend string
	Remote  string
	Branch  string
}

// ErrNotFound is returned by Load if config.toml is missing.
var ErrNotFound = errors.New("config: config.toml not found")

// Load reads dir/config.toml and validates it.
func Load(dir string) (*Config, error) {
	path := filepath.Join(dir, FileName)
	f, err := os.Open(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, ErrNotFound
		}
		return nil, fmt.Errorf("config: open %s: %w", path, err)
	}
	defer f.Close()

	var c Config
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
		eq := strings.Index(line, "=")
		if eq < 0 {
			return nil, fmt.Errorf("config: line %d: no '='", lineNo)
		}
		key := strings.TrimSpace(line[:eq])
		val := strings.TrimSpace(line[eq+1:])
		val = strings.Trim(val, `"`)
		if section != "sync" {
			return nil, fmt.Errorf("config: line %d: unknown section [%s]", lineNo, section)
		}
		switch key {
		case "backend":
			c.Backend = val
		case "remote":
			c.Remote = val
		case "branch":
			c.Branch = val
		default:
			return nil, fmt.Errorf("config: line %d: unknown key %q under [sync]", lineNo, key)
		}
	}
	if err := scanner.Err(); err != nil {
		return nil, fmt.Errorf("config: scan: %w", err)
	}
	if c.Backend == "" {
		c.Backend = "git"
	}
	if c.Backend != "git" {
		return nil, fmt.Errorf("config: backend %q not supported in v1", c.Backend)
	}
	if c.Remote == "" {
		return nil, fmt.Errorf("config: [sync].remote is required")
	}
	if c.Branch == "" {
		c.Branch = "main"
	}
	return &c, nil
}

// Save writes config.toml to dir, atomically (temp file + rename).
func (c *Config) Save(dir string) error {
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return fmt.Errorf("config: mkdir %s: %w", dir, err)
	}
	body := fmt.Sprintf("[sync]\nbackend = %q\nremote  = %q\nbranch  = %q\n", c.Backend, c.Remote, c.Branch)
	tmp, err := os.CreateTemp(dir, FileName+".tmp-*")
	if err != nil {
		return err
	}
	tmpPath := tmp.Name()
	if _, err := tmp.WriteString(body); err != nil {
		tmp.Close()
		os.Remove(tmpPath)
		return err
	}
	tmp.Close()
	return os.Rename(tmpPath, filepath.Join(dir, FileName))
}
