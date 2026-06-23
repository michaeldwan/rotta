package state

import (
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestLoadNoState(t *testing.T) {
	dir := t.TempDir()
	_, err := Load(dir)
	require.ErrorIs(t, err, ErrNoState, "Load fresh dir")
}

func TestLoadMalformed(t *testing.T) {
	dir := t.TempDir()
	require.NoError(t, os.WriteFile(filepath.Join(dir, stateFile), []byte("{not json"), 0o644), "write")
	_, err := Load(dir)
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
	require.NoError(t, want.Save(dir), "Save")
	got, err := Load(dir)
	require.NoError(t, err, "Load")
	assert.Equal(t, want.ActorID, got.ActorID, "ActorID")
	assert.Equal(t, want.Backends["default"].LastSyncedAt, got.Backends["default"].LastSyncedAt, "LastSyncedAt")
}

func TestSaveAtomic(t *testing.T) {
	dir := t.TempDir()
	first := &State{ActorID: "01first"}
	require.NoError(t, first.Save(dir), "Save first")
	// No temp files left behind after a successful save.
	entries, _ := os.ReadDir(dir)
	for _, e := range entries {
		assert.NotContains(t, e.Name(), ".tmp-", "leftover temp file: %s", e.Name())
	}
	// A subsequent Save replaces the file in place.
	second := &State{ActorID: "01second"}
	require.NoError(t, second.Save(dir), "Save second")
	got, err := Load(dir)
	require.NoError(t, err, "Load")
	assert.Equal(t, "01second", got.ActorID, "ActorID")
}

func TestNewActorIDDistinct(t *testing.T) {
	a := NewActorID()
	b := NewActorID()
	assert.NotEqual(t, a, b, "NewActorID returned same value twice: %q", a)
	assert.Len(t, a, 16, "want 16 (Crockford base32)")
}

// TestAcquireSyncLockContention spawns a helper subprocess that holds the
// lock, then verifies a second AcquireSyncLock in the parent fails fast with
// ErrLockHeld rather than blocking.
func TestAcquireSyncLockContention(t *testing.T) {
	if os.Getenv("THINGS_LOCK_HELPER") == "1" {
		dir := os.Getenv("THINGS_LOCK_DIR")
		lock, err := AcquireSyncLock(dir)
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

	got, err := AcquireSyncLock(dir)
	if got != nil {
		got.Release()
	}
	require.ErrorIs(t, err, ErrLockHeld, "AcquireSyncLock contended")
}

func TestAcquireSyncLockReleaseAllowsReacquire(t *testing.T) {
	dir := t.TempDir()
	first, err := AcquireSyncLock(dir)
	require.NoError(t, err, "first acquire")
	require.NoError(t, first.Release(), "release")
	second, err := AcquireSyncLock(dir)
	require.NoError(t, err, "reacquire")
	second.Release()
}
