package devhelpers

import (
	"os"
	"os/exec"
	"path/filepath"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestStripSyncFiles(t *testing.T) {
	dir := t.TempDir()
	removed := []string{"config.json", "sync-state.json", "things.db.web.lock"}
	removedDirs := []string{"sync-default.git"}
	kept := []string{"things.db", "keep.txt"}

	for _, name := range removed {
		require.NoError(t, os.WriteFile(filepath.Join(dir, name), []byte("x"), 0o644))
	}
	for _, name := range removedDirs {
		require.NoError(t, os.MkdirAll(filepath.Join(dir, name, "objects"), 0o755))
	}
	for _, name := range kept {
		require.NoError(t, os.WriteFile(filepath.Join(dir, name), []byte("x"), 0o644))
	}

	require.NoError(t, stripSyncFiles(dir))

	for _, name := range removed {
		assert.NoFileExists(t, filepath.Join(dir, name))
	}
	for _, name := range removedDirs {
		assert.NoDirExists(t, filepath.Join(dir, name))
	}
	for _, name := range kept {
		assert.FileExists(t, filepath.Join(dir, name))
	}
}

// writeFixtureDB creates a minimal live-store fixture directory: a things.db
// (a real SQLite file when sqlite3 is on PATH, so recaptureDB's .backup leg
// gets exercised end to end; a placeholder file otherwise, in which case
// recaptureDB short-circuits before ever touching it) plus sync files that
// Seed must strip.
func writeFixtureDB(t *testing.T, dir string) {
	t.Helper()
	dbPath := filepath.Join(dir, "things.db")
	if _, err := exec.LookPath("sqlite3"); err == nil {
		cmd := exec.Command("sqlite3", dbPath, "CREATE TABLE things (id TEXT PRIMARY KEY);")
		out, err := cmd.CombinedOutput()
		require.NoError(t, err, string(out))
	} else {
		require.NoError(t, os.WriteFile(dbPath, []byte("sqlite placeholder"), 0o644))
	}
	require.NoError(t, os.WriteFile(filepath.Join(dir, "config.json"), []byte("{}"), 0o644))
	require.NoError(t, os.WriteFile(filepath.Join(dir, "sync-state.json"), []byte("{}"), 0o644))
	require.NoError(t, os.MkdirAll(filepath.Join(dir, "sync-default.git", "objects"), 0o755))
	require.NoError(t, os.WriteFile(filepath.Join(dir, "things.db.web.lock"), []byte("x"), 0o644))
}

func TestSeed(t *testing.T) {
	fixture := t.TempDir()
	writeFixtureDB(t, fixture)
	t.Setenv("THINGS_DIR", fixture)

	storageRoot := t.TempDir()
	targetDir := filepath.Join(storageRoot, "things-dev")

	require.NoError(t, Seed(targetDir))

	assert.FileExists(t, filepath.Join(targetDir, "things.db"))
	assert.NoFileExists(t, filepath.Join(targetDir, "config.json"))
	assert.NoFileExists(t, filepath.Join(targetDir, "sync-state.json"))
	assert.NoDirExists(t, filepath.Join(targetDir, "sync-default.git"))
	assert.NoFileExists(t, filepath.Join(targetDir, "things.db.web.lock"))

	// Idempotent: a second call against an already-seeded target is a no-op,
	// not an error, and leaves the store in place.
	require.NoError(t, Seed(targetDir))
	assert.FileExists(t, filepath.Join(targetDir, "things.db"))
}

func TestSeedNoLiveStore(t *testing.T) {
	empty := t.TempDir()
	t.Setenv("THINGS_DIR", filepath.Join(empty, "does-not-exist"))

	storageRoot := t.TempDir()
	targetDir := filepath.Join(storageRoot, "things-dev")

	err := Seed(targetDir)
	assert.ErrorContains(t, err, "no live store found")
}

// TestAcquireLock exercises acquireLock directly: it must succeed on an
// unheld lockfile, and the returned release func must actually release the
// flock — a second acquireLock call against the same path after release must
// not block waiting on the (already-released) prior holder.
func TestAcquireLock(t *testing.T) {
	path := filepath.Join(t.TempDir(), "seed.lock")

	release, err := acquireLock(path)
	require.NoError(t, err)
	release()

	release2, err := acquireLock(path)
	require.NoError(t, err)
	release2()
}

// TestCopyDir exercises copyDir directly: file contents and a nested
// directory structure must survive the copy unchanged.
func TestCopyDir(t *testing.T) {
	src := t.TempDir()
	require.NoError(t, os.WriteFile(filepath.Join(src, "top.txt"), []byte("top"), 0o644))
	require.NoError(t, os.MkdirAll(filepath.Join(src, "nested"), 0o755))
	require.NoError(t, os.WriteFile(filepath.Join(src, "nested", "inner.txt"), []byte("inner"), 0o644))

	dst := t.TempDir()
	require.NoError(t, copyDir(src, dst))

	top, err := os.ReadFile(filepath.Join(dst, "top.txt"))
	require.NoError(t, err)
	assert.Equal(t, "top", string(top))

	inner, err := os.ReadFile(filepath.Join(dst, "nested", "inner.txt"))
	require.NoError(t, err)
	assert.Equal(t, "inner", string(inner))
}
