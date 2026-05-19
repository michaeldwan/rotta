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
