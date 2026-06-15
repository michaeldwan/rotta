package provenance

import (
	"encoding/json"
	"errors"
	"strings"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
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
	require.NoError(t, json.Unmarshal(raw, &s), "decode %s", raw)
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
		if !assert.True(t, ok, "missing key %q", k) {
			continue
		}
		assert.Equal(t, v, decodeString(t, raw), "%s = %s", k, raw)
	}
	_, ok := got["agent"]
	assert.False(t, ok, "agent should be absent when no AI env set; got %s", got["agent"])
}

func TestDetectNotInGitRepo(t *testing.T) {
	s := stubEnv{
		env: map[string]string{"USER": "bob"},
		wd:  "/tmp",
	}
	got := Detect(s.build())

	for _, k := range []string{"git_remote", "git_dir", "worktree"} {
		_, ok := got[k]
		assert.False(t, ok, "expected %q absent outside git repo, got %s", k, got[k])
	}
	assert.Equal(t, "/tmp", decodeString(t, got["cwd"]), "cwd")
	assert.Equal(t, "bob", decodeString(t, got["created_by"]), "created_by")
}

func TestActorPriorityThingsActor(t *testing.T) {
	s := stubEnv{env: map[string]string{
		"THINGS_ACTOR": "explicit",
		"AI_AGENT":     "claude",
		"USER":         "alice",
	}}
	got := Detect(s.build())
	assert.Equal(t, "explicit", decodeString(t, got["created_by"]), "created_by")
}

func TestActorPriorityAIAgent(t *testing.T) {
	s := stubEnv{env: map[string]string{
		"AI_AGENT": "claude-code_2-1-140_agent",
		"USER":     "alice",
	}}
	got := Detect(s.build())
	assert.Equal(t, "claude-code_2-1-140_agent", decodeString(t, got["created_by"]), "created_by")
}

func TestActorFallbackUnknown(t *testing.T) {
	s := stubEnv{env: map[string]string{}}
	got := Detect(s.build())
	assert.Equal(t, "unknown", decodeString(t, got["created_by"]), "created_by")
}

func TestAgentDetectionClaudeCode(t *testing.T) {
	s := stubEnv{env: map[string]string{
		"CLAUDECODE": "1",
		"AI_AGENT":   "claude-code_2-1-140_agent",
		"USER":       "alice",
	}}
	got := Detect(s.build())
	assert.Equal(t, "claude-code_2-1-140_agent", decodeString(t, got["agent"]), "agent")
}

func TestAgentDetectionClaudeCodeFallbackName(t *testing.T) {
	s := stubEnv{env: map[string]string{"CLAUDECODE": "1"}}
	got := Detect(s.build())
	assert.Equal(t, "claude-code", decodeString(t, got["agent"]), "agent")
}

func TestAgentDetectionAIAgentOnly(t *testing.T) {
	s := stubEnv{env: map[string]string{"AI_AGENT": "some-agent"}}
	got := Detect(s.build())
	assert.Equal(t, "some-agent", decodeString(t, got["agent"]), "agent")
}

func TestAgentAbsentWhenNoSignal(t *testing.T) {
	s := stubEnv{env: map[string]string{"USER": "alice"}}
	got := Detect(s.build())
	_, ok := got["agent"]
	assert.False(t, ok, "agent should be absent; got %s", got["agent"])
}

func TestSessionFromClaudeCode(t *testing.T) {
	s := stubEnv{env: map[string]string{
		"CLAUDE_CODE_SESSION_ID": "550e8400-e29b-41d4-a716-446655440000",
	}}
	// Truncated to the first 8 hex chars — fixed-width and mechanically checkable.
	assert.Equal(t, "550e8400", Session(s.build()), "Session")
}

func TestSessionThingsSessionOverridesClaudeCode(t *testing.T) {
	s := stubEnv{env: map[string]string{
		"THINGS_SESSION":         "deadbeefcafe",
		"CLAUDE_CODE_SESSION_ID": "550e8400-e29b-41d4-a716-446655440000",
	}}
	assert.Equal(t, "deadbeef", Session(s.build()), "Session (THINGS_SESSION wins)")
}

func TestSessionAbsentWhenNoSignal(t *testing.T) {
	s := stubEnv{env: map[string]string{"USER": "alice"}}
	assert.Empty(t, Session(s.build()), "Session")
	_, ok := Detect(s.build())["session"]
	assert.False(t, ok, "session property should be absent when no signal")
}

func TestDetectIncludesSession(t *testing.T) {
	s := stubEnv{env: map[string]string{
		"USER":                   "alice",
		"CLAUDE_CODE_SESSION_ID": "abcdef0123456789",
	}}
	got := Detect(s.build())
	assert.Equal(t, "abcdef01", decodeString(t, got["session"]), "session")
}

func TestSessionShorterThanEightPreserved(t *testing.T) {
	s := stubEnv{env: map[string]string{"THINGS_SESSION": "abc"}}
	assert.Equal(t, "abc", Session(s.build()), "Session")
}
