// Package project resolves the active scope set: the query-time boundary that
// scopes list/ready/tree and the values stamped into a new thing's scopes.
//
// A scope is a typed identifier, kind:value. The kind is recovered from a bare
// value's shape by one classifier (Classify) and never re-guessed once stored.
// An already-typed kind:value id is preserved as-is.
// Resolution rules:
//
//  1. $THINGS_PROJECT — an exclusive pin: exactly one scope. A typed
//     kind:value id is kept verbatim; otherwise a bare value is classified by
//     shape (this is how non-repo automation and tests force a scope). It does
//     not union with a detected remote.
//  2. otherwise the union of project:<name> from .things.toml (`project =
//     "..."`, found walking up from cwd) and git:<remote> from origin
//     (normalized so ssh/https/scp forms of the same repo resolve identically).
//     One or both may resolve; the result is their union.
//  3. neither resolves — loud error, never guess.
package project

import (
	"bufio"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"github.com/michaeldwan/things/internal/repoenv"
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

// Env holds injectable dependencies for reading local git/repo and OS context.
// It is an alias for repoenv.Env, the single shared home for that wiring, so
// project resolution and provenance detection accept the same caller-supplied
// hooks. Nil fields default to real implementations.
type Env = repoenv.Env

// Kind is the type prefix of a scope. The kind is decided once by Classify and
// stored, never re-guessed.
type Kind string

const (
	KindGit     Kind = "git"     // a normalized git remote, host/path
	KindProject Kind = "project" // an explicit name from config or THINGS_PROJECT
	KindPath    Kind = "path"    // a filesystem path (leading '/')
)

// Scope is a typed scope identifier. Its canonical form is the string
// kind:value (Scope.ID).
type Scope struct {
	Kind  Kind
	Value string
}

// ID returns the canonical kind:value string form of the scope.
func (s Scope) ID() string { return string(s.Kind) + ":" + s.Value }

// Classify decides a scope's kind from a bare value's shape, the single place
// the git/project/path decision is made:
//
//	leading '/'  -> path:<value>    (a filesystem path)
//	else has '/' -> git:<value>     (a normalized git remote, host/path)
//	else         -> project:<value> (an explicit name)
//
// The leading-'/' branch comes FIRST and matters: an absolute path contains '/'
// and would otherwise misfile as git. This mirrors the SQL backfill in
// migration 014 — keep the two branch orders identical, a divergence would
// classify the same value differently at backfill vs. write time.
func Classify(value string) Scope {
	switch {
	case strings.HasPrefix(value, "/"):
		return Scope{Kind: KindPath, Value: value}
	case strings.Contains(value, "/"):
		return Scope{Kind: KindGit, Value: value}
	default:
		return Scope{Kind: KindProject, Value: value}
	}
}

// ParseID recognizes a value that is already a typed kind:value id and returns
// the corresponding Scope. The tool prints these ids (prime, tui), so a user
// can paste one straight back into --project; without this they would be
// re-run through NormalizeRemote+Classify, which mangles the colon (an
// scp-style host:path split) and misfiles the kind. A bare value with no known
// kind prefix returns ok=false — the caller classifies it instead.
func ParseID(value string) (Scope, bool) {
	kind, rest, found := strings.Cut(value, ":")
	if !found {
		return Scope{}, false
	}
	switch Kind(kind) {
	case KindGit, KindProject, KindPath:
		return Scope{Kind: Kind(kind), Value: rest}, true
	default:
		return Scope{}, false
	}
}

// ResolveScopeArg resolves a single scope argument the same way --project does:
// an already-typed kind:value id is kept verbatim, and a bare value is
// normalized like a remote and classified. Callers that need to reject an empty
// input should do so before calling this.
func ResolveScopeArg(value string) string {
	return resolveScope(value).ID()
}

// resolveScope is the shared Scope-valued implementation of ResolveScopeArg and
// THINGS_PROJECT handling. It keeps typed ids verbatim and normalizes/classifies
// bare values. Only bare values are trimmed before classification; whitespace
// inside a typed id's value is preserved so `project:foo ` stays `project:foo `.
func resolveScope(value string) Scope {
	if s, ok := ParseID(value); ok {
		return s
	}
	return Classify(NormalizeRemote(strings.TrimSpace(value)))
}

// Resolution carries the resolved scope set. THINGS_PROJECT pins exactly one
// scope; otherwise the set is the union of the config name and the git remote,
// either or both.
type Resolution struct {
	Scopes []Scope
}

// IDs returns the canonical kind:value id of each resolved scope, in order.
func (r Resolution) IDs() []string {
	ids := make([]string, len(r.Scopes))
	for i, s := range r.Scopes {
		ids[i] = s.ID()
	}
	return ids
}

// Resolve returns the active scope set, or ErrUnresolved.
//
// THINGS_PROJECT is an exclusive pin: when set it yields exactly one scope,
// kept verbatim if already typed and otherwise classified by shape, then the
// function returns early without consulting the config or remote. Otherwise
// Resolve unions the independently-reachable inputs — project:<name> from
// .things.toml and git:<remote> from origin — and returns whichever resolved.
// Neither resolving is ErrUnresolved.
func Resolve(env Env) (Resolution, error) {
	v := env.LookupEnv(EnvVar)
	if strings.TrimSpace(v) != "" {
		return Resolution{Scopes: []Scope{resolveScope(v)}}, nil
	}

	// Only shape-ambiguous, user-supplied input (THINGS_PROJECT, --project) runs
	// through Classify. The config name and the origin remote are structurally
	// known sources — a `.things.toml` value is definitionally a project name
	// (even one shaped like a/b stays project:), the remote is definitionally
	// git — so they are typed directly.
	var scopes []Scope
	if cwd, err := env.WorkDir(); err == nil && cwd != "" {
		if p, ok, err := configWalkUp(cwd); err != nil {
			return Resolution{}, err
		} else if ok {
			scopes = append(scopes, Scope{Kind: KindProject, Value: p})
		}
	}
	if v, err := env.Git("remote", "get-url", "origin"); err == nil && v != "" {
		scopes = append(scopes, Scope{Kind: KindGit, Value: NormalizeRemote(v)})
	}
	if len(scopes) == 0 {
		return Resolution{}, ErrUnresolved
	}
	return Resolution{Scopes: scopes}, nil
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
// rejected so the boundary file cannot silently rot.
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
//	git@github.com:michaeldwan/things.git    -> github.com/michaeldwan/things
//	https://github.com/michaeldwan/things.git -> github.com/michaeldwan/things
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
