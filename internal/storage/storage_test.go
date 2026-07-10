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

	got, err := Resolve(Options{Release: true})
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

	got, err := Resolve(Options{Release: true})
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

	got, err := Resolve(Options{Release: true})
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

	got, err := Resolve(Options{DBPath: dbPath, Release: true})
	require.NoError(t, err)

	assert.Equal(t, Dir(dir), got.Dir)
	assert.Equal(t, dbPath, got.DBPath())
	assert.Equal(t, filepath.Join(dir, "sync.lock"), got.SyncLockPath())
}

func TestResolveNonReleaseUsesIsolatedDir(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "isolated")
	t.Setenv("THINGS_ISOLATED_DIR", dir)
	t.Setenv("THINGS_DIR", "")
	t.Setenv("THINGS_DB", "")

	got, err := Resolve(Options{})
	require.NoError(t, err)

	assert.Equal(t, Dir(dir), got.Dir)
	assert.Equal(t, filepath.Join(dir, "things.db"), got.DBPath())
}

func TestResolveNonReleaseErrorsWithoutIsolatedDir(t *testing.T) {
	t.Setenv("THINGS_ISOLATED_DIR", "")

	_, err := Resolve(Options{})
	require.Error(t, err)
	assert.Contains(t, err.Error(), "THINGS_ISOLATED_DIR")
	assert.Contains(t, err.Error(), "things-dev")
	assert.Contains(t, err.Error(), "things")
}

func TestResolveNonReleaseIgnoresThingsDirAndDB(t *testing.T) {
	t.Run("unset THINGS_ISOLATED_DIR still errors despite THINGS_DIR/THINGS_DB/--db", func(t *testing.T) {
		t.Setenv("THINGS_ISOLATED_DIR", "")
		t.Setenv("THINGS_DIR", t.TempDir())
		t.Setenv("THINGS_DB", filepath.Join(t.TempDir(), "t.db"))

		_, err := Resolve(Options{DBPath: filepath.Join(t.TempDir(), "opt.db")})
		require.Error(t, err, "THINGS_DIR/THINGS_DB/--db must not satisfy a non-release resolve")
		assert.Contains(t, err.Error(), "THINGS_ISOLATED_DIR")
	})

	t.Run("set THINGS_ISOLATED_DIR resolves there, not to THINGS_DIR/THINGS_DB/--db", func(t *testing.T) {
		isolated := filepath.Join(t.TempDir(), "isolated")
		t.Setenv("THINGS_ISOLATED_DIR", isolated)
		t.Setenv("THINGS_DIR", t.TempDir())
		t.Setenv("THINGS_DB", filepath.Join(t.TempDir(), "t.db"))

		got, err := Resolve(Options{DBPath: filepath.Join(t.TempDir(), "opt.db")})
		require.NoError(t, err)
		assert.Equal(t, Dir(isolated), got.Dir)
	})
}

func TestResolveReleaseIgnoresIsolatedDir(t *testing.T) {
	xdg := filepath.Join(t.TempDir(), "xdg")
	t.Setenv("XDG_CONFIG_HOME", xdg)
	t.Setenv("THINGS_DIR", "")
	t.Setenv("THINGS_DB", "")
	t.Setenv("THINGS_ISOLATED_DIR", filepath.Join(t.TempDir(), "isolated"))

	got, err := Resolve(Options{Release: true})
	require.NoError(t, err)

	dir := filepath.Join(xdg, "things")
	assert.Equal(t, Dir(dir), got.Dir)
}

func TestResolveRejectsIncompatibleOverrides(t *testing.T) {
	t.Run("things dir and things db", func(t *testing.T) {
		t.Setenv("THINGS_DIR", t.TempDir())
		t.Setenv("THINGS_DB", filepath.Join(t.TempDir(), "t.db"))

		_, err := Resolve(Options{Release: true})
		require.Error(t, err)
		assert.Contains(t, err.Error(), "THINGS_DIR cannot be combined with THINGS_DB")
	})

	t.Run("things dir and db option", func(t *testing.T) {
		t.Setenv("THINGS_DIR", t.TempDir())
		t.Setenv("THINGS_DB", "")

		_, err := Resolve(Options{DBPath: filepath.Join(t.TempDir(), "t.db"), Release: true})
		require.Error(t, err)
		assert.Contains(t, err.Error(), "THINGS_DIR cannot be combined with --db")
	})
}
