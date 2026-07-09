package state

import (
	"errors"
	"os"
	"os/exec"
	"os/user"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestLoadNoState(t *testing.T) {
	dir := t.TempDir()
	_, err := Load(filepath.Join(dir, stateFile))
	require.ErrorIs(t, err, ErrNoState, "Load fresh dir")
}

func TestLoadMalformed(t *testing.T) {
	dir := t.TempDir()
	require.NoError(t, os.WriteFile(filepath.Join(dir, stateFile), []byte("{not json"), 0o644), "write")
	_, err := Load(filepath.Join(dir, stateFile))
	var pe *ParseError
	require.ErrorAs(t, err, &pe, "Load malformed: want *ParseError")
	assert.Contains(t, pe.Path, stateFile, "ParseError.Path should contain %q", stateFile)
}

func TestSaveLoadRoundTrip(t *testing.T) {
	dir := t.TempDir()
	want := &State{
		ActorID: "01abc",
		Backends: map[string]Backend{
			"default": {LastSyncedAt: "2026-05-15T20:07:30.123Z"},
		},
	}
	require.NoError(t, want.Save(filepath.Join(dir, stateFile)), "Save")
	got, err := Load(filepath.Join(dir, stateFile))
	require.NoError(t, err, "Load")
	assert.Equal(t, want.ActorID, got.ActorID, "ActorID")
	assert.Equal(t, want.Backends["default"].LastSyncedAt, got.Backends["default"].LastSyncedAt, "LastSyncedAt")
}

func TestSaveAtomic(t *testing.T) {
	dir := t.TempDir()
	first := &State{ActorID: "01first"}
	require.NoError(t, first.Save(filepath.Join(dir, stateFile)), "Save first")
	// No temp files left behind after a successful save.
	entries, _ := os.ReadDir(dir)
	for _, e := range entries {
		assert.NotContains(t, e.Name(), ".tmp-", "leftover temp file: %s", e.Name())
	}
	// A subsequent Save replaces the file in place.
	second := &State{ActorID: "01second"}
	require.NoError(t, second.Save(filepath.Join(dir, stateFile)), "Save second")
	got, err := Load(filepath.Join(dir, stateFile))
	require.NoError(t, err, "Load")
	assert.Equal(t, "01second", got.ActorID, "ActorID")
}

func TestDeriveActorIDMachineIdentity(t *testing.T) {
	u, err := user.Current()
	require.NoError(t, err, "user.Current")
	require.NotEmpty(t, u.Username, "OS account has a username")
	host, err := os.Hostname()
	require.NoError(t, err, "hostname")

	assert.Equal(t, u.Username+"@"+host, DeriveActorID(), "actor id is username@hostname")
	assert.False(t, strings.HasPrefix(DeriveActorID(), "@"), "no leading @ (username sourced from user.Current, not $USER)")
}

// TestDeriveActorIDGitIndependent proves the id is byte-identical whether it is
// derived from inside a repo whose git config forces a work email (via a
// hasconfig/includeIf override, as on the reporter's machine) or from a neutral
// cwd — DeriveActorID must invoke no git subprocess and read no git config.
func TestDeriveActorIDGitIndependent(t *testing.T) {
	// A global gitconfig that swaps in a work email for any repo whose remote URL
	// matches gitlab.example — the includeIf shape that made the old git-email
	// derivation cwd-dependent.
	home := t.TempDir()
	workCfg := filepath.Join(home, "work.gitconfig")
	require.NoError(t, os.WriteFile(workCfg, []byte("[user]\n\temail = work@example.com\n"), 0o644), "write work gitconfig")
	global := filepath.Join(home, "gitconfig")
	globalBody := "[user]\n\temail = personal@example.com\n" +
		"[includeIf \"hasconfig:remote.*.url:https://gitlab.example/**\"]\n\tpath = " + workCfg + "\n"
	require.NoError(t, os.WriteFile(global, []byte(globalBody), 0o644), "write global gitconfig")
	t.Setenv("GIT_CONFIG_GLOBAL", global)
	t.Setenv("GIT_CONFIG_SYSTEM", os.DevNull)

	// A repo carrying the matching remote URL, so `git config user.email` inside it
	// would resolve to work@example.com.
	repo := t.TempDir()
	for _, args := range [][]string{
		{"init", "-q"},
		{"remote", "add", "origin", "https://gitlab.example/team/proj.git"},
	} {
		cmd := exec.Command("git", args...)
		cmd.Dir = repo
		require.NoError(t, cmd.Run(), "git %v", args)
	}

	t.Chdir(repo)
	fromWorkRepo := DeriveActorID()
	t.Chdir(t.TempDir())
	fromNeutral := DeriveActorID()

	assert.Equal(t, fromNeutral, fromWorkRepo, "actor id must not vary with cwd git config")
}

// TestAcquireSyncLockContention spawns a helper subprocess that holds the
// lock, then verifies a second AcquireSyncLock in the parent fails fast with
// ErrLockHeld rather than blocking.
func TestAcquireSyncLockContention(t *testing.T) {
	if os.Getenv("THINGS_LOCK_HELPER") == "1" {
		dir := os.Getenv("THINGS_LOCK_DIR")
		lock, err := AcquireSyncLock(filepath.Join(dir, lockFile))
		if err != nil {
			os.Stderr.WriteString("helper acquire: " + err.Error())
			os.Exit(2)
		}
		// Signal parent we have the lock.
		signal := filepath.Join(dir, "helper.ready")
		os.WriteFile(signal, []byte("ok"), 0o644)
		// Park until parent removes the signal, or 30s safety timeout.
		deadline := time.Now().Add(30 * time.Second)
		for time.Now().Before(deadline) {
			if _, err := os.Stat(signal); errors.Is(err, os.ErrNotExist) {
				break
			}
			time.Sleep(20 * time.Millisecond)
		}
		_ = lock.Release()
		os.Exit(0)
	}

	dir := t.TempDir()
	cmd := exec.Command(os.Args[0], "-test.run", "TestAcquireSyncLockContention")
	cmd.Env = append(os.Environ(), "THINGS_LOCK_HELPER=1", "THINGS_LOCK_DIR="+dir)
	require.NoError(t, cmd.Start(), "start helper")
	defer func() {
		os.Remove(filepath.Join(dir, "helper.ready"))
		cmd.Wait()
	}()

	// Wait for the helper to acquire the lock.
	signal := filepath.Join(dir, "helper.ready")
	for range 200 {
		if _, err := os.Stat(signal); err == nil {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	_, err := os.Stat(signal)
	require.NoError(t, err, "helper never acquired lock")

	got, err := AcquireSyncLock(filepath.Join(dir, lockFile))
	if got != nil {
		got.Release()
	}
	require.ErrorIs(t, err, ErrLockHeld, "AcquireSyncLock contended")
}

func TestAcquireSyncLockReleaseAllowsReacquire(t *testing.T) {
	dir := t.TempDir()
	first, err := AcquireSyncLock(filepath.Join(dir, lockFile))
	require.NoError(t, err, "first acquire")
	require.NoError(t, first.Release(), "release")
	second, err := AcquireSyncLock(filepath.Join(dir, lockFile))
	require.NoError(t, err, "reacquire")
	second.Release()
}
