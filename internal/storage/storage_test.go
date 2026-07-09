package storage

import (
	"path/filepath"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestResolveDefaultXDG(t *testing.T) {
	xdg := filepath.Join(t.TempDir(), "xdg")
	t.Setenv("XDG_CONFIG_HOME", xdg)
	t.Setenv("THINGS_DIR", "")
	t.Setenv("THINGS_DB", "")

	got, err := Resolve(Options{})
	require.NoError(t, err)

	dir := filepath.Join(xdg, "things")
	assert.Equal(t, Dir(dir), got.Dir)
	assert.Equal(t, filepath.Join(dir, "things.db"), got.DBPath())
	assert.Equal(t, filepath.Join(dir, "backups"), got.BackupsDir())
	assert.Equal(t, filepath.Join(dir, "config.json"), got.SyncConfigPath())
	assert.Equal(t, filepath.Join(dir, "sync-state.json"), got.SyncStatePath())
	assert.Equal(t, filepath.Join(dir, "sync.lock"), got.SyncLockPath())
	assert.Equal(t, filepath.Join(dir, "sync-default.git"), got.SyncGitDir("default"))
}

func TestResolveThingsDirIsolatesLocalStoragePaths(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "things-home")
	t.Setenv("THINGS_DIR", dir)
	t.Setenv("THINGS_DB", "")

	got, err := Resolve(Options{})
	require.NoError(t, err)

	assert.Equal(t, Dir(dir), got.Dir)
	assert.Equal(t, filepath.Join(dir, "things.db"), got.DBPath())
	assert.Equal(t, filepath.Join(dir, "backups"), got.BackupsDir())
	assert.Equal(t, filepath.Join(dir, "config.json"), got.SyncConfigPath())
	assert.Equal(t, filepath.Join(dir, "sync-state.json"), got.SyncStatePath())
	assert.Equal(t, filepath.Join(dir, "sync.lock"), got.SyncLockPath())
	assert.Equal(t, filepath.Join(dir, "sync-work.git"), got.SyncGitDir("work"))
}

func TestResolveExactThingsDB(t *testing.T) {
	dir := t.TempDir()
	dbPath := filepath.Join(dir, "t.db")
	t.Setenv("THINGS_DIR", "")
	t.Setenv("THINGS_DB", dbPath)

	got, err := Resolve(Options{})
	require.NoError(t, err)

	assert.Equal(t, Dir(dir), got.Dir)
	assert.Equal(t, dbPath, got.DBPath())
	assert.Equal(t, filepath.Join(dir, "backups"), got.BackupsDir())
}

func TestResolveExactDBOption(t *testing.T) {
	dir := t.TempDir()
	dbPath := filepath.Join(dir, "t.db")
	t.Setenv("THINGS_DIR", "")
	t.Setenv("THINGS_DB", "")

	got, err := Resolve(Options{DBPath: dbPath})
	require.NoError(t, err)

	assert.Equal(t, Dir(dir), got.Dir)
	assert.Equal(t, dbPath, got.DBPath())
	assert.Equal(t, filepath.Join(dir, "sync.lock"), got.SyncLockPath())
}

func TestResolveRejectsIncompatibleOverrides(t *testing.T) {
	t.Run("things dir and things db", func(t *testing.T) {
		t.Setenv("THINGS_DIR", t.TempDir())
		t.Setenv("THINGS_DB", filepath.Join(t.TempDir(), "t.db"))

		_, err := Resolve(Options{})
		require.Error(t, err)
		assert.Contains(t, err.Error(), "THINGS_DIR cannot be combined with THINGS_DB")
	})

	t.Run("things dir and db option", func(t *testing.T) {
		t.Setenv("THINGS_DIR", t.TempDir())
		t.Setenv("THINGS_DB", "")

		_, err := Resolve(Options{DBPath: filepath.Join(t.TempDir(), "t.db")})
		require.Error(t, err)
		assert.Contains(t, err.Error(), "THINGS_DIR cannot be combined with --db")
	})
}
