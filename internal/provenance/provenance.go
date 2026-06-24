// Package provenance auto-detects environment properties for newly created things.
package provenance

import (
	"encoding/json"
	"os"

	"github.com/michaeldwan/things/internal/repoenv"
)

// Env holds injectable dependencies for reading local git/repo and OS context.
// It is an alias for repoenv.Env, the single shared home for that wiring, so
// provenance detection and project resolution accept the same caller-supplied
// hooks. Nil fields default to real implementations.
type Env = repoenv.Env

// Detect returns the auto-captured provenance properties for `things new`.
// Missing signals are simply absent from the map.
func Detect(env Env) map[string]json.RawMessage {
	out := map[string]json.RawMessage{}

	if cwd, err := env.WorkDir(); err == nil && cwd != "" {
		out["cwd"] = toJSON(cwd)
	}

	// `rev-parse --git-dir` is the cheapest "are we in a repo?" probe.
	// If it fails, skip the remaining git calls — they'd all fail too.
	if v, err := env.Git("rev-parse", "--git-dir"); err == nil && v != "" {
		out["git_dir"] = toJSON(v)
		if v, err := env.Git("rev-parse", "--show-toplevel"); err == nil && v != "" {
			out["worktree"] = toJSON(v)
		}
		if v, err := env.Git("remote", "get-url", "origin"); err == nil && v != "" {
			out["git_remote"] = toJSON(v)
		}
	}

	// created_by and session are no longer written into the property bag: they
	// are first-class columns on things now (012_identity_columns.sql), stamped
	// per write in createThing. Writing them here too would double-record. agent
	// stays a property — it has no column twin.
	if agent := resolveAgent(env); agent != "" {
		out["agent"] = toJSON(agent)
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
		if v := env.LookupEnv(k); v != "" {
			return v
		}
	}
	return "unknown"
}

// CurrentHost is Host with the default Env. Use this from write paths.
func CurrentHost() string { return Host(Env{}) }

// Host returns the machine identity stamped into the *_host columns, the origin
// of a write on a one-DB-per-machine fleet. Precedence: $THINGS_HOST (explicit
// override, e.g. to give a machine a stable readable name) → os.Hostname(). It
// returns "" only when both are unavailable — an honest empty, never an invented
// value. Unlike Session, Host is not truncated: a hostname is already short and
// human-readable ("which machine was I on").
func Host(env Env) string {
	if v := env.LookupEnv("THINGS_HOST"); v != "" {
		return v
	}
	if h, err := os.Hostname(); err == nil {
		return h
	}
	return ""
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
		if v := env.LookupEnv(k); v != "" {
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
	ai := env.LookupEnv("AI_AGENT")
	if env.LookupEnv("CLAUDECODE") != "" {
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
