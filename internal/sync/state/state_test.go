package state

import (
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestLoadNoState(t *testing.T) {
	dir := t.TempDir()
	_, err := Load(dir)
	if !errors.Is(err, ErrNoState) {
		t.Fatalf("Load fresh dir: err = %v, want ErrNoState", err)
	}
}

func TestLoadMalformed(t *testing.T) {
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, stateFile), []byte("{not json"), 0o644); err != nil {
		t.Fatalf("write: %v", err)
	}
	_, err := Load(dir)
	var pe *ParseError
	if !errors.As(err, &pe) {
		t.Fatalf("Load malformed: err = %v, want *ParseError", err)
	}
	if !strings.Contains(pe.Path, stateFile) {
		t.Errorf("ParseError.Path = %q, want to contain %q", pe.Path, stateFile)
	}
}

func TestSaveLoadRoundTrip(t *testing.T) {
	dir := t.TempDir()
	want := &State{
		ActorID: "01abc",
		Backends: map[string]Backend{
			"default": {LastSyncedAt: "2026-05-15T20:07:30.123Z"},
		},
	}
	if err := want.Save(dir); err != nil {
		t.Fatalf("Save: %v", err)
	}
	got, err := Load(dir)
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	if got.ActorID != want.ActorID {
		t.Errorf("ActorID = %q, want %q", got.ActorID, want.ActorID)
	}
	if got.Backends["default"].LastSyncedAt != want.Backends["default"].LastSyncedAt {
		t.Errorf("LastSyncedAt = %q, want %q", got.Backends["default"].LastSyncedAt, want.Backends["default"].LastSyncedAt)
	}
}

func TestSaveAtomic(t *testing.T) {
	dir := t.TempDir()
	first := &State{ActorID: "01first"}
	if err := first.Save(dir); err != nil {
		t.Fatalf("Save first: %v", err)
	}
	// No temp files left behind after a successful save.
	entries, _ := os.ReadDir(dir)
	for _, e := range entries {
		if strings.Contains(e.Name(), ".tmp-") {
			t.Errorf("leftover temp file: %s", e.Name())
		}
	}
	// A subsequent Save replaces the file in place.
	second := &State{ActorID: "01second"}
	if err := second.Save(dir); err != nil {
		t.Fatalf("Save second: %v", err)
	}
	got, err := Load(dir)
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	if got.ActorID != "01second" {
		t.Errorf("ActorID = %q, want 01second", got.ActorID)
	}
}

func TestNewActorIDDistinct(t *testing.T) {
	a := NewActorID()
	b := NewActorID()
	if a == b {
		t.Errorf("NewActorID returned same value twice: %q", a)
	}
	if len(a) != 26 {
		t.Errorf("len = %d, want 26 (ULID)", len(a))
	}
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
	if err := cmd.Start(); err != nil {
		t.Fatalf("start helper: %v", err)
	}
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
	if _, err := os.Stat(signal); err != nil {
		t.Fatalf("helper never acquired lock: %v", err)
	}

	got, err := AcquireSyncLock(dir)
	if got != nil {
		got.Release()
	}
	if !errors.Is(err, ErrLockHeld) {
		t.Fatalf("AcquireSyncLock contended: err = %v, want ErrLockHeld", err)
	}
}

func TestAcquireSyncLockReleaseAllowsReacquire(t *testing.T) {
	dir := t.TempDir()
	first, err := AcquireSyncLock(dir)
	if err != nil {
		t.Fatalf("first acquire: %v", err)
	}
	if err := first.Release(); err != nil {
		t.Fatalf("release: %v", err)
	}
	second, err := AcquireSyncLock(dir)
	if err != nil {
		t.Fatalf("reacquire: %v", err)
	}
	second.Release()
}
