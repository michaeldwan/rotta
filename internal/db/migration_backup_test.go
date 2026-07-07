package db

import (
	"errors"
	"os"
	"path/filepath"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"zombiezen.com/go/sqlite"
	"zombiezen.com/go/sqlite/sqlitex"
)

// backupExists reports whether path.backup exists.
func backupExists(path string) bool {
	_, err := os.Stat(backupPath(path))
	return err == nil
}

// requireBackupSchemaVersion opens the backup read-only and returns its user_version.
func requireBackupSchemaVersion(t *testing.T, backup string) int {
	t.Helper()
	conn, err := sqlite.OpenConn(backup, sqlite.OpenReadOnly)
	require.NoError(t, err, "open backup %s", backup)
	defer conn.Close()

	v, err := DatabaseSchemaVersion(conn)
	require.NoError(t, err, "read backup %s user_version", backup)
	return v
}

// requireNoBackupSidecars checks that no WAL/SHM files were created for the
// backup, because VACUUM INTO writes a self-contained database.
func requireNoBackupSidecars(t *testing.T, path string) {
	t.Helper()
	for _, suffix := range []string{"-wal", "-shm"} {
		_, err := os.Stat(backupPath(path) + suffix)
		assert.True(t, errors.Is(err, os.ErrNotExist), "backup must not create %s file", suffix)
	}
}

func previousTargetSchemaVersion(t *testing.T) int {
	t.Helper()
	set, err := loadMigrationSet()
	require.NoError(t, err)
	require.GreaterOrEqual(t, len(set.files), 2, "backup tests need at least two migrations")
	return set.files[len(set.files)-2].version
}

func TestBackupBeforeMigration(t *testing.T) {
	path := filepath.Join(t.TempDir(), "test.db")
	previous := previousTargetSchemaVersion(t)

	db, err := OpenAtVersion(path, previous)
	require.NoError(t, err, "open DB one version behind")

	// Seed a row so we can prove the backup captured data, not just schema.
	conn, err := db.Conn(t.Context())
	require.NoError(t, err, "get connection to one-version-behind DB")
	require.NoError(t, sqlitex.ExecuteTransient(conn,
		"INSERT INTO things (id, title, body, status, type, created_at, updated_at, updated_by) VALUES (?, 'seed', '', 'observed', 'work', 1000, 1000, 'x');",
		&sqlitex.ExecOptions{Args: []any{"thaaaaaaaaaaaaaaa1"}}))
	db.Put(conn)
	require.NoError(t, db.Close(), "close one-version-behind DB")

	db, err = Open(path)
	require.NoError(t, err, "migrate DB to current")
	defer db.Close()

	require.True(t, backupExists(path), "backup should exist after migration")
	assert.Equal(t, previous, requireBackupSchemaVersion(t, backupPath(path)),
		"backup should be at the pre-migration version")
	requireNoBackupSidecars(t, path)

	// The backup is a complete DB: seeded row survives and is readable read-only.
	bconn, err := sqlite.OpenConn(backupPath(path), sqlite.OpenReadOnly)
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

	// Clear any backup that might have been created. (There should not be one,
	// but this makes the assertion independent of that detail.)
	_ = os.Remove(backupPath(path))

	db, err = Open(path)
	require.NoError(t, err, "re-open current DB")
	defer db.Close()

	assert.False(t, backupExists(path), "current DB should not create or recreate a backup")
}

func TestNoBackupForNewDB(t *testing.T) {
	path := filepath.Join(t.TempDir(), "test.db")

	db, err := Open(path)
	require.NoError(t, err, "open fresh DB")
	defer db.Close()

	assert.False(t, backupExists(path), "fresh DB should not create a backup")
}

func TestBackupOverwritesExisting(t *testing.T) {
	path := filepath.Join(t.TempDir(), "test.db")
	previous := previousTargetSchemaVersion(t)

	db, err := OpenAtVersion(path, previous)
	require.NoError(t, err, "open DB one version behind")
	require.NoError(t, db.Close(), "close one-version-behind DB")

	// Pre-seed the backup path with junk so we can prove the migration replaces it.
	backup := backupPath(path)
	require.NoError(t, os.WriteFile(backup, []byte("not a database"), 0o644), "write junk backup")

	db, err = Open(path)
	require.NoError(t, err, "migrate DB to current")
	defer db.Close()

	require.True(t, backupExists(path), "backup should exist after migration")
	assert.Equal(t, previous, requireBackupSchemaVersion(t, backup),
		"backup should be a valid DB at the pre-migration version, replacing junk")
	requireNoBackupSidecars(t, path)
}
