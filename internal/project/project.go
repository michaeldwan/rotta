// Package project resolves the active project: the query-time boundary that
// scopes list/ready/tree and the value stamped into a new thing's scope.
//
// A project is not a row and not a primitive — it is the existing `scope`
// facet. Canonical identity is a normalized git remote. Resolution order:
//
//  1. $THINGS_PROJECT          — explicit override (also how non-repo
//     automation and tests pin a project)
//  2. .things.toml             — `project = "..."`, found walking up from cwd
//  3. normalized git remote    — origin, canonicalized so ssh/https/scp forms
//     of the same repo resolve identically
//  4. loud error               — never guess
package project

import (
	"bufio"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
)

// ConfigFileName is the per-project config read while walking up from cwd.
const ConfigFileName = ".things.toml"

// EnvVar is the explicit-override environment variable.
const EnvVar = "THINGS_PROJECT"

// ErrUnresolved is returned by Resolve when no project can be determined. The
// message instructs the user to create a config or set up a remote — the one
// thing we will not do is guess.
var ErrUnresolved = errors.New(
	"project: cannot resolve a project — set " + EnvVar + ", create a " +
		ConfigFileName + ` with project = "...", or run inside a git repo with an origin remote`)

// Env holds injectable dependencies. Nil fields default to real
// implementations. Mirrors provenance.Env so the two can share a caller's
// wiring without coupling the packages.
type Env struct {
	Getenv func(string) string
	Getwd  func() (string, error)
	RunGit func(args ...string) (string, error)
}

func (e Env) getenv(k string) string {
	if e.Getenv != nil {
		return e.Getenv(k)
	}
	return os.Getenv(k)
}

func (e Env) getwd() (string, error) {
	if e.Getwd != nil {
		return e.Getwd()
	}
	return os.Getwd()
}

func (e Env) runGit(args ...string) (string, error) {
	if e.RunGit != nil {
		return e.RunGit(args...)
	}
	out, err := exec.Command("git", args...).Output()
	if err != nil {
		return "", err
	}
	return strings.TrimSpace(string(out)), nil
}

// Resolution names how the active project was determined, for surfaces (prime)
// that explain the boundary to the user.
type Resolution struct {
	Project string
	Source  string // "env" | "config" | "remote"
}

// Resolve returns the active project and how it was found, or ErrUnresolved.
func Resolve(env Env) (Resolution, error) {
	if v := strings.TrimSpace(env.getenv(EnvVar)); v != "" {
		return Resolution{Project: NormalizeRemote(v), Source: "env"}, nil
	}
	if cwd, err := env.getwd(); err == nil && cwd != "" {
		if p, ok, err := configWalkUp(cwd); err != nil {
			return Resolution{}, err
		} else if ok {
			return Resolution{Project: p, Source: "config"}, nil
		}
	}
	if v, err := env.runGit("remote", "get-url", "origin"); err == nil && v != "" {
		return Resolution{Project: NormalizeRemote(v), Source: "remote"}, nil
	}
	return Resolution{}, ErrUnresolved
}

// configWalkUp searches dir and each ancestor for ConfigFileName, returning the
// first project value found. A malformed config that is found is a hard error —
// a present-but-broken boundary must not silently fall through to the remote.
func configWalkUp(dir string) (string, bool, error) {
	for {
		path := filepath.Join(dir, ConfigFileName)
		if _, err := os.Stat(path); err == nil {
			p, err := readConfigProject(path)
			if err != nil {
				return "", false, err
			}
			return p, true, nil
		}
		parent := filepath.Dir(dir)
		if parent == dir {
			return "", false, nil
		}
		dir = parent
	}
}

// readConfigProject parses .things.toml strictly. The file is intentionally
// tiny and hand-parsed — one key, no third-party TOML dep, unknown keys
// rejected so the boundary file cannot silently rot. Mirrors the strict reader
// in internal/sync/config.
func readConfigProject(path string) (string, error) {
	f, err := os.Open(path)
	if err != nil {
		return "", fmt.Errorf("project: open %s: %w", path, err)
	}
	defer f.Close()

	project := ""
	scanner := bufio.NewScanner(f)
	lineNo := 0
	for scanner.Scan() {
		lineNo++
		line := strings.TrimSpace(scanner.Text())
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		if strings.HasPrefix(line, "[") && strings.HasSuffix(line, "]") {
			return "", fmt.Errorf("project: %s line %d: %s has no sections, only top-level keys", path, lineNo, ConfigFileName)
		}
		rawKey, rawVal, found := strings.Cut(line, "=")
		if !found {
			return "", fmt.Errorf("project: %s line %d: no '='", path, lineNo)
		}
		key := strings.TrimSpace(rawKey)
		val := strings.Trim(strings.TrimSpace(rawVal), `"`)
		if key != "project" {
			return "", fmt.Errorf("project: %s line %d: unknown key %q (only \"project\" is allowed)", path, lineNo, key)
		}
		project = val
	}
	if err := scanner.Err(); err != nil {
		return "", fmt.Errorf("project: scan %s: %w", path, err)
	}
	if project == "" {
		return "", fmt.Errorf("project: %s: project key is required and must be non-empty", path)
	}
	return project, nil
}

// NormalizeRemote canonicalizes a git remote (or a project string) to a stable
// host/path identity so the ssh, https, and scp-style forms of one repo
// resolve identically:
//
//	git@github.com:michaeldwan/agent-tasks.git    -> github.com/michaeldwan/agent-tasks
//	https://github.com/michaeldwan/agent-tasks.git -> github.com/michaeldwan/agent-tasks
//	ssh://git@github.com:22/michaeldwan/repo.git   -> github.com/michaeldwan/repo
//
// It is idempotent: a value already in canonical form (or an arbitrary
// non-URL project name from a config file) is returned unchanged. The host is
// lowercased; the path is preserved as-is.
func NormalizeRemote(raw string) string {
	s := strings.TrimSpace(raw)
	if s == "" {
		return s
	}

	// Strip scheme: scheme://[user@]host[:port]/path
	if _, after, found := strings.Cut(s, "://"); found {
		s = stripUserinfo(after)
		host, rest := splitHostPath(s, '/')
		return join(canonHost(host), rest)
	}

	// scp-style: [user@]host:path (host has no slash before the colon).
	if host, path, found := strings.Cut(s, ":"); found && !strings.Contains(host, "/") {
		host = stripUserinfo(host)
		return join(canonHost(host), trimGit(strings.TrimPrefix(path, "/")))
	}

	// Already host/path or an opaque project name — leave it, just trim .git.
	return trimGit(s)
}

func stripUserinfo(s string) string {
	if _, after, found := strings.Cut(s, "@"); found {
		return after
	}
	return s
}

// splitHostPath splits "host[:port]/path" on the first sep into host and the
// remainder, dropping any :port from the host.
func splitHostPath(s string, sep byte) (string, string) {
	host, rest, found := strings.Cut(s, string(sep))
	if h, _, ok := strings.Cut(host, ":"); ok {
		host = h
	}
	if !found {
		return host, ""
	}
	return host, trimGit(rest)
}

func canonHost(h string) string { return strings.ToLower(h) }

func trimGit(p string) string { return strings.TrimSuffix(p, ".git") }

func join(host, path string) string {
	if path == "" {
		return host
	}
	return host + "/" + path
}
