package provenance

import (
	"encoding/json"
	"errors"
	"strings"
	"testing"
)

type stubEnv struct {
	env map[string]string
	wd  string
	git map[string]string // joined args -> output
}

func (s stubEnv) build() Env {
	return Env{
		Getenv: func(k string) string { return s.env[k] },
		Getwd:  func() (string, error) { return s.wd, nil },
		RunGit: func(args ...string) (string, error) {
			if v, ok := s.git[strings.Join(args, " ")]; ok {
				return v, nil
			}
			return "", errors.New("not in a git repo")
		},
	}
}

func decodeString(t *testing.T, raw json.RawMessage) string {
	t.Helper()
	var s string
	if err := json.Unmarshal(raw, &s); err != nil {
		t.Fatalf("decode %s: %v", raw, err)
	}
	return s
}

func TestDetectInGitRepo(t *testing.T) {
	s := stubEnv{
		env: map[string]string{"USER": "alice"},
		wd:  "/home/alice/work",
		git: map[string]string{
			"remote get-url origin":     "git@github.com:alice/repo.git",
			"rev-parse --git-dir":       "/home/alice/work/.git",
			"rev-parse --show-toplevel": "/home/alice/work",
		},
	}

	got := Detect(s.build())

	want := map[string]string{
		"cwd":        "/home/alice/work",
		"git_remote": "git@github.com:alice/repo.git",
		"git_dir":    "/home/alice/work/.git",
		"worktree":   "/home/alice/work",
		"created_by": "alice",
	}
	for k, v := range want {
		raw, ok := got[k]
		if !ok {
			t.Errorf("missing key %q", k)
			continue
		}
		if decodeString(t, raw) != v {
			t.Errorf("%s = %s, want %q", k, raw, v)
		}
	}
	if _, ok := got["agent"]; ok {
		t.Errorf("agent should be absent when no AI env set; got %s", got["agent"])
	}
}

func TestDetectNotInGitRepo(t *testing.T) {
	s := stubEnv{
		env: map[string]string{"USER": "bob"},
		wd:  "/tmp",
	}
	got := Detect(s.build())

	for _, k := range []string{"git_remote", "git_dir", "worktree"} {
		if _, ok := got[k]; ok {
			t.Errorf("expected %q absent outside git repo, got %s", k, got[k])
		}
	}
	if decodeString(t, got["cwd"]) != "/tmp" {
		t.Errorf("cwd = %s, want /tmp", got["cwd"])
	}
	if decodeString(t, got["created_by"]) != "bob" {
		t.Errorf("created_by = %s, want bob", got["created_by"])
	}
}

func TestActorPriorityThingsActor(t *testing.T) {
	s := stubEnv{env: map[string]string{
		"THINGS_ACTOR": "explicit",
		"AI_AGENT":     "claude",
		"USER":         "alice",
	}}
	got := Detect(s.build())
	if decodeString(t, got["created_by"]) != "explicit" {
		t.Errorf("created_by = %s, want explicit", got["created_by"])
	}
}

func TestActorPriorityAIAgent(t *testing.T) {
	s := stubEnv{env: map[string]string{
		"AI_AGENT": "claude-code_2-1-140_agent",
		"USER":     "alice",
	}}
	got := Detect(s.build())
	if decodeString(t, got["created_by"]) != "claude-code_2-1-140_agent" {
		t.Errorf("created_by = %s, want claude-code_2-1-140_agent", got["created_by"])
	}
}

func TestActorFallbackUnknown(t *testing.T) {
	s := stubEnv{env: map[string]string{}}
	got := Detect(s.build())
	if decodeString(t, got["created_by"]) != "unknown" {
		t.Errorf("created_by = %s, want unknown", got["created_by"])
	}
}

func TestAgentDetectionClaudeCode(t *testing.T) {
	s := stubEnv{env: map[string]string{
		"CLAUDECODE": "1",
		"AI_AGENT":   "claude-code_2-1-140_agent",
		"USER":       "alice",
	}}
	got := Detect(s.build())
	if decodeString(t, got["agent"]) != "claude-code_2-1-140_agent" {
		t.Errorf("agent = %s, want claude-code_2-1-140_agent", got["agent"])
	}
}

func TestAgentDetectionClaudeCodeFallbackName(t *testing.T) {
	s := stubEnv{env: map[string]string{"CLAUDECODE": "1"}}
	got := Detect(s.build())
	if decodeString(t, got["agent"]) != "claude-code" {
		t.Errorf("agent = %s, want claude-code", got["agent"])
	}
}

func TestAgentDetectionAIAgentOnly(t *testing.T) {
	s := stubEnv{env: map[string]string{"AI_AGENT": "some-agent"}}
	got := Detect(s.build())
	if decodeString(t, got["agent"]) != "some-agent" {
		t.Errorf("agent = %s, want some-agent", got["agent"])
	}
}

func TestAgentAbsentWhenNoSignal(t *testing.T) {
	s := stubEnv{env: map[string]string{"USER": "alice"}}
	got := Detect(s.build())
	if _, ok := got["agent"]; ok {
		t.Errorf("agent should be absent; got %s", got["agent"])
	}
}

func TestSessionFromClaudeCode(t *testing.T) {
	s := stubEnv{env: map[string]string{
		"CLAUDE_CODE_SESSION_ID": "550e8400-e29b-41d4-a716-446655440000",
	}}
	// Truncated to the first 8 hex chars — fixed-width and mechanically checkable.
	if got := Session(s.build()); got != "550e8400" {
		t.Errorf("Session = %q, want 550e8400", got)
	}
}

func TestSessionThingsSessionOverridesClaudeCode(t *testing.T) {
	s := stubEnv{env: map[string]string{
		"THINGS_SESSION":         "deadbeefcafe",
		"CLAUDE_CODE_SESSION_ID": "550e8400-e29b-41d4-a716-446655440000",
	}}
	if got := Session(s.build()); got != "deadbeef" {
		t.Errorf("Session = %q, want deadbeef (THINGS_SESSION wins)", got)
	}
}

func TestSessionAbsentWhenNoSignal(t *testing.T) {
	s := stubEnv{env: map[string]string{"USER": "alice"}}
	if got := Session(s.build()); got != "" {
		t.Errorf("Session = %q, want empty", got)
	}
	if _, ok := Detect(s.build())["session"]; ok {
		t.Error("session property should be absent when no signal")
	}
}

func TestDetectIncludesSession(t *testing.T) {
	s := stubEnv{env: map[string]string{
		"USER":                   "alice",
		"CLAUDE_CODE_SESSION_ID": "abcdef0123456789",
	}}
	got := Detect(s.build())
	if decodeString(t, got["session"]) != "abcdef01" {
		t.Errorf("session = %s, want abcdef01", got["session"])
	}
}

func TestSessionShorterThanEightPreserved(t *testing.T) {
	s := stubEnv{env: map[string]string{"THINGS_SESSION": "abc"}}
	if got := Session(s.build()); got != "abc" {
		t.Errorf("Session = %q, want abc", got)
	}
}
