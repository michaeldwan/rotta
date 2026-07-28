package db

import (
	"errors"
	"os"
	"path/filepath"
	"testing"

	"github.com/michaeldwan/things/internal/backup"
	"github.com/michaeldwan/things/internal/storage"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"zombiezen.com/go/sqlite"
	"zombiezen.com/go/sqlite/sqlitex"
)

// backupExists reports whether the backups dir contains any recognized backup.
func backupExists(t *testing.T, path string) bool {
	t.Helper()
	backups, err := backup.List(backupsDir(path))
	require.NoError(t, err)
	for _, file := range backups {
		assert.Equal(t, backup.Name(file.CreatedAt, file.Reason), filepath.Base(file.Path))
	}
	return len(backups) > 0
}

// requireBackupSchemaVersion opens the backup read-only and returns its user_version.
func requireBackupSchemaVersion(t *testing.T, snapshotPath string) int {
	t.Helper()
	conn, err := sqlite.OpenConn(snapshotPath, sqlite.OpenReadOnly)
	require.NoError(t, err, "open backup %s", snapshotPath)
	defer conn.Close()

	v, err := DatabaseSchemaVersion(conn)
	require.NoError(t, err, "read backup %s user_version", snapshotPath)
	return v
}

// requireNoBackupSidecars checks that no WAL/SHM files were created for the
// backup, because VACUUM INTO writes a self-contained database.
func requireNoBackupSidecars(t *testing.T, path string) {
	t.Helper()
	backups, err := backup.List(backupsDir(path))
	require.NoError(t, err)
	for _, file := range backups {
		for _, suffix := range []string{"-wal", "-shm"} {
			_, err := os.Stat(file.Path + suffix)
			assert.True(t, errors.Is(err, os.ErrNotExist), "backup must not create %s file", suffix)
		}
	}
}

func backupsDir(path string) string {
	return storage.FromDBPath(path).BackupsDir()
}

func previousMigrationSet(t *testing.T) migrationSet {
	t.Helper()
	set, err := loadMigrationSet()
	require.NoError(t, err)
	require.GreaterOrEqual(t, len(set.files), 2, "migration tests need at least two migrations")
	return migrationSet{files: set.files[:len(set.files)-1]}
}

func TestBackupBeforeMigration(t *testing.T) {
	path := filepath.Join(t.TempDir(), "test.db")
	previousSet := previousMigrationSet(t)
	previous := previousSet.targetVersion()

	db, err := openWithMigrationSet(path, backupsDir(path), previousSet)
	require.NoError(t, err, "open DB one version behind")

	// Seed a row so we can prove the backup captured data, not just schema.
	// Migration 049 renamed the stored literal, so the seed follows the schema
	// version being backed up rather than today's type name.
	seedType := "note"
	if previous < 49 {
		seedType = "observation"
	}
	conn, err := db.Conn(t.Context())
	require.NoError(t, err, "get connection to one-version-behind DB")
	require.NoError(t, sqlitex.ExecuteTransient(conn,
		"INSERT INTO things (id, title, body, status, type, created_at, updated_at, updated_by) VALUES (?, 'seed', '', 'open', ?, 1000, 1000, 'x');",
		&sqlitex.ExecOptions{Args: []any{"thaaaaaaaaaaaaaaa1", seedType}}))
	db.Put(conn)
	require.NoError(t, db.Close(), "close one-version-behind DB")

	db, err = Open(path)
	require.NoError(t, err, "migrate DB to current")
	defer db.Close()

	backups, err := backup.List(backupsDir(path))
	require.NoError(t, err)
	require.Len(t, backups, 1, "migration should create exactly one backup")
	assert.NoFileExists(t, path+".backup", "migration should not write the legacy sidecar")
	backupFile := backups[0]
	assert.Equal(t, backup.Premigrate, backupFile.Reason)
	assert.Equal(t, backup.Name(backupFile.CreatedAt, backup.Premigrate), filepath.Base(backupFile.Path))
	assert.Equal(t, previous, requireBackupSchemaVersion(t, backupFile.Path),
		"backup should be at the pre-migration version")
	requireNoBackupSidecars(t, path)

	// The backup is a complete DB: seeded row survives and is readable read-only.
	bconn, err := sqlite.OpenConn(backupFile.Path, sqlite.OpenReadOnly)
	require.NoError(t, err, "open backup read-only")
	defer bconn.Close()
	rowCount := 0
	require.NoError(t, sqlitex.ExecuteTransient(bconn,
		"SELECT count(*) FROM things WHERE id = ?;",
		&sqlitex.ExecOptions{
			Args: []any{"thaaaaaaaaaaaaaaa1"},
			ResultFunc: func(stmt *sqlite.Stmt) error {
				rowCount = stmt.ColumnInt(0)
				return nil
			},
		}))
	assert.Equal(t, 1, rowCount, "seeded row should survive in backup")

	conn, err = db.Conn(t.Context())
	require.NoError(t, err, "get connection to migrated DB")
	defer db.Put(conn)

	v, err := DatabaseSchemaVersion(conn)
	require.NoError(t, err, "read migrated DB user_version")
	assert.Equal(t, TargetSchemaVersion(), v, "main DB should be at the current version")
}

func TestNoBackupWhenCurrent(t *testing.T) {
	path := filepath.Join(t.TempDir(), "test.db")

	db, err := Open(path)
	require.NoError(t, err, "first open should create and migrate DB")
	require.NoError(t, db.Close(), "close current DB")

	db, err = Open(path)
	require.NoError(t, err, "re-open current DB")
	defer db.Close()

	assert.False(t, backupExists(t, path), "current DB should not create or recreate a backup")
	assert.NoFileExists(t, path+".backup", "current DB should not write the legacy sidecar")
}

func TestNoBackupForNewDB(t *testing.T) {
	path := filepath.Join(t.TempDir(), "test.db")

	db, err := Open(path)
	require.NoError(t, err, "open fresh DB")
	defer db.Close()

	assert.False(t, backupExists(t, path), "fresh DB should not create a backup")
	assert.NoFileExists(t, path+".backup", "fresh DB should not write the legacy sidecar")
}
