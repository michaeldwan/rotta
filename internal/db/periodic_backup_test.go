package db

import (
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/michaeldwan/things/internal/backup"
	"github.com/michaeldwan/things/internal/storage"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func resolvedTestStorage(t *testing.T) storage.Resolved {
	t.Helper()
	store, err := storage.Resolve(storage.Options{DBPath: filepath.Join(t.TempDir(), "things.db"), Release: true})
	require.NoError(t, err)
	return store
}

func requireBackups(t *testing.T, backupsDir string) []backup.File {
	t.Helper()
	backups, err := backup.List(backupsDir)
	require.NoError(t, err)
	return backups
}

func withOpenTime(t time.Time) OpenOption {
	return withOpenNow(func() time.Time { return t })
}

func TestOpenStoragePeriodicBackupCreatesDueBackup(t *testing.T) {
	store := resolvedTestStorage(t)
	now := time.Date(2026, 7, 8, 12, 0, 0, 0, time.UTC)

	database, err := OpenStorage(store)
	require.NoError(t, err, "create current DB")
	require.NoError(t, database.Close())

	database, err = OpenStorage(store, WithPeriodicBackup(true), withOpenTime(now))
	require.NoError(t, err, "open with due periodic backup")
	defer database.Close()

	backups := requireBackups(t, store.BackupsDir())
	require.Len(t, backups, 1)
	assert.Equal(t, backup.Periodic, backups[0].Reason)
	assert.Equal(t, filepath.Join(store.BackupsDir(), backup.Name(now, backup.Periodic)), backups[0].Path)
}

func TestOpenStoragePeriodicBackupInsideIntervalDoesNotDuplicate(t *testing.T) {
	store := resolvedTestStorage(t)
	now := time.Date(2026, 7, 8, 12, 0, 0, 0, time.UTC)

	database, err := OpenStorage(store)
	require.NoError(t, err, "create current DB")
	require.NoError(t, database.Close())

	database, err = OpenStorage(store, WithPeriodicBackup(true), withOpenTime(now))
	require.NoError(t, err, "create first periodic backup")
	require.NoError(t, database.Close())

	database, err = OpenStorage(store, WithPeriodicBackup(true), withOpenTime(now.Add(time.Hour)))
	require.NoError(t, err, "reopen inside periodic interval")
	defer database.Close()

	backups := requireBackups(t, store.BackupsDir())
	require.Len(t, backups, 1)
	assert.Equal(t, backup.Name(now, backup.Periodic), filepath.Base(backups[0].Path))
}

func TestOpenStoragePeriodicBackupSkipsFreshDB(t *testing.T) {
	store := resolvedTestStorage(t)
	now := time.Date(2026, 7, 8, 12, 0, 0, 0, time.UTC)

	database, err := OpenStorage(store, WithPeriodicBackup(true), withOpenTime(now))
	require.NoError(t, err, "open fresh DB with periodic backup enabled")
	defer database.Close()

	assert.Empty(t, requireBackups(t, store.BackupsDir()))
}

func TestOpenStoragePeriodicBackupFailureFailsOpen(t *testing.T) {
	store := resolvedTestStorage(t)
	now := time.Date(2026, 7, 8, 12, 0, 0, 0, time.UTC)

	database, err := OpenStorage(store)
	require.NoError(t, err, "create current DB")
	require.NoError(t, database.Close())

	require.NoError(t, os.WriteFile(store.BackupsDir(), []byte("not a directory"), 0o644))

	database, err = OpenStorage(store, WithPeriodicBackup(true), withOpenTime(now))
	require.Error(t, err)
	assert.Contains(t, err.Error(), "db: periodic backup")
	assert.Nil(t, database)
}
