// Package provenance auto-detects environment properties for newly created things.
package provenance

import (
	"encoding/json"
	"os"
	"os/exec"
	"strings"
	"sync"
)

// Env holds injectable dependencies. Nil fields default to real implementations.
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

// Detect returns the auto-captured provenance properties for `things new`.
// Missing signals are simply absent from the map.
func Detect(env Env) map[string]json.RawMessage {
	out := map[string]json.RawMessage{}

	if cwd, err := env.getwd(); err == nil && cwd != "" {
		out["cwd"] = toJSON(cwd)
	}

	// `rev-parse --git-dir` is the cheapest "are we in a repo?" probe.
	// If it fails, skip the remaining git calls — they'd all fail too.
	if v, err := env.runGit("rev-parse", "--git-dir"); err == nil && v != "" {
		out["git_dir"] = toJSON(v)
		if v, err := env.runGit("rev-parse", "--show-toplevel"); err == nil && v != "" {
			out["worktree"] = toJSON(v)
		}
		if v, err := env.runGit("remote", "get-url", "origin"); err == nil && v != "" {
			out["git_remote"] = toJSON(v)
		}
	}

	out["created_by"] = toJSON(Actor(env))
	if agent := resolveAgent(env); agent != "" {
		out["agent"] = toJSON(agent)
	}
	if s := Session(env); s != "" {
		out["session"] = toJSON(s)
	}

	return out
}

// CurrentActor is Actor with the default Env. Use this from write paths;
// reserve Actor(Env{...}) for tests that need to inject getenv.
func CurrentActor() string { return Actor(Env{}) }

// Actor picks the first non-empty signal among:
// $THINGS_ACTOR, $AI_AGENT, $USER. Falls back to "unknown".
func Actor(env Env) string {
	for _, k := range []string{"THINGS_ACTOR", "AI_AGENT", "USER"} {
		if v := env.getenv(k); v != "" {
			return v
		}
	}
	return "unknown"
}

// CurrentSession is Session with the default Env. Use this from write paths.
func CurrentSession() string { return Session(Env{}) }

// Session returns the harness session identifier, or "" when no session signal
// is present (provenance omits session rather than inventing one). Precedence:
// $THINGS_SESSION (explicit override, any harness) → $CLAUDE_CODE_SESSION_ID.
//
// Claude Code is covered natively via CLAUDE_CODE_SESSION_ID. Any other harness
// adopts session-scoped provenance by exporting THINGS_SESSION into the
// environment its `things` invocations inherit — that is the documented
// adoption point for codex, custom harnesses, and the opencode plugin. A
// subagent inherits its parent's session id (observed: Claude Code reuses
// CLAUDE_CODE_SESSION_ID across child sessions, marking them with
// CLAUDE_CODE_CHILD_SESSION=1), so parent and subagent stamp the same session.
//
// The stored form is the first 8 hex chars of the source id — fixed-width, so
// it is mechanically checkable, and compact. 8 hex chars ≈ 4 billion values;
// collision risk is negligible at realistic concurrent-session counts. The full
// id is preserved nowhere.
func Session(env Env) string {
	for _, k := range []string{"THINGS_SESSION", "CLAUDE_CODE_SESSION_ID"} {
		if v := env.getenv(k); v != "" {
			return shortSession(v)
		}
	}
	return ""
}

// shortSession truncates a session id to its first 8 chars. Session ids are
// UUIDs whose first 8 chars are hex (the hyphen falls at index 8); a shorter or
// non-UUID override is returned as-is up to 8 chars.
func shortSession(v string) string {
	if len(v) > 8 {
		return v[:8]
	}
	return v
}

// resolveAgent returns an AI agent identifier if one is detected.
// CLAUDECODE=1 → $AI_AGENT or "claude-code". $AI_AGENT alone → its value.
func resolveAgent(env Env) string {
	ai := env.getenv("AI_AGENT")
	if env.getenv("CLAUDECODE") != "" {
		if ai != "" {
			return ai
		}
		return "claude-code"
	}
	return ai
}

func toJSON(v string) json.RawMessage {
	b, _ := json.Marshal(v) // string marshal never fails
	return b
}

// Context captures host/git metadata for a change row. Result is cached
// per-process: it doesn't change within one CLI invocation, and bulk NDJSON
// streams would otherwise fork git per line.
//
// Missing signals omit keys. Never errors — best-effort, returns "{}" on full
// miss.
func Context(env Env) json.RawMessage {
	if env.Getenv == nil && env.Getwd == nil && env.RunGit == nil {
		contextOnce.Do(func() { contextCache = computeContext(env) })
		return contextCache
	}
	return computeContext(env)
}

// CurrentContext is Context with the default Env. Use this from write paths.
func CurrentContext() json.RawMessage { return Context(Env{}) }

var (
	contextOnce  sync.Once
	contextCache json.RawMessage
)

func computeContext(env Env) json.RawMessage {
	obj := map[string]any{}
	if h, err := os.Hostname(); err == nil && h != "" {
		obj["hostname"] = h
	}
	if v, err := env.runGit("rev-parse", "--git-dir"); err == nil && v != "" {
		if commit, err := env.runGit("rev-parse", "HEAD"); err == nil && commit != "" {
			obj["git_commit"] = commit
		}
		if out, err := env.runGit("status", "--porcelain"); err == nil {
			obj["git_dirty"] = strings.TrimSpace(out) != ""
		}
	}
	b, _ := json.Marshal(obj)
	return b
}
