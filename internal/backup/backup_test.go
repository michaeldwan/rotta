package backup

import (
	"errors"
	"os"
	"path/filepath"
	"sort"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"zombiezen.com/go/sqlite"
	"zombiezen.com/go/sqlite/sqlitex"
)

func TestNameParseName(t *testing.T) {
	now := time.Date(2026, 7, 8, 16, 30, 45, 123, time.FixedZone("test", -7*60*60))
	expectedTime := time.Date(2026, 7, 8, 23, 30, 45, 0, time.UTC)

	for _, reason := range []Reason{Premigrate, Periodic, Manual, Scope} {
		t.Run(string(reason), func(t *testing.T) {
			is := assert.New(t)

			name := Name(now, reason)
			parsedTime, parsedReason, ok := parseName(name)

			is.Equal("things-20260708T233045Z-"+string(reason)+".db", name)
			is.True(ok)
			is.Equal(expectedTime, parsedTime)
			is.Equal(reason, parsedReason)
		})
	}
}

func TestParseNameRejectsUnrelatedNames(t *testing.T) {
	for _, name := range []string{
		"",
		"things-20260708T233045Z-periodic",
		"backup-20260708T233045Z-periodic.db",
		"things-not-a-time-periodic.db",
		"things-20260708T233045Z-unknown.db",
		"things-20260708T233045Z.db",
	} {
		t.Run(name, func(t *testing.T) {
			_, _, ok := parseName(name)
			assert.False(t, ok)
		})
	}
}

func TestCreate(t *testing.T) {
	must := require.New(t)
	is := assert.New(t)

	dir := t.TempDir()
	dbPath := filepath.Join(dir, "things.db")
	backupsDir := filepath.Join(dir, "backups")
	conn, err := sqlite.OpenConn(dbPath)
	must.NoError(err)
	defer conn.Close()

	must.NoError(sqlitex.ExecuteTransient(conn,
		"CREATE TABLE seeds (id TEXT PRIMARY KEY, value TEXT);",
		nil,
	))
	must.NoError(sqlitex.ExecuteTransient(conn,
		"INSERT INTO seeds (id, value) VALUES ('seed-1', 'present');",
		nil,
	))

	now := time.Date(2026, 7, 8, 16, 30, 45, 0, time.FixedZone("test", -7*60*60))
	file, err := Create(conn, backupsDir, Periodic, now)
	must.NoError(err)

	expected := filepath.Join(backupsDir, "things-20260708T233045Z-periodic.db")
	is.Equal(expected, file.Path)
	is.Equal(Periodic, file.Reason)
	is.Equal(time.Date(2026, 7, 8, 23, 30, 45, 0, time.UTC), file.CreatedAt)
	is.Positive(file.Size)
	is.FileExists(file.Path)

	info, err := os.Stat(file.Path)
	must.NoError(err)
	is.Equal(os.FileMode(0o600), info.Mode().Perm(), "backup file should be owner-readable/writable only")

	dirInfo, err := os.Stat(backupsDir)
	must.NoError(err)
	is.Equal(os.FileMode(0o700), dirInfo.Mode().Perm(), "backups directory should be owner-accessible only")

	assertNoSidecars(t, file.Path)

	backupConn, err := sqlite.OpenConn(file.Path, sqlite.OpenReadOnly)
	must.NoError(err)
	defer backupConn.Close()

	var value string
	must.NoError(sqlitex.ExecuteTransient(backupConn,
		"SELECT value FROM seeds WHERE id = 'seed-1';",
		&sqlitex.ExecOptions{
			ResultFunc: func(stmt *sqlite.Stmt) error {
				value = stmt.ColumnText(0)
				return nil
			},
		},
	))
	is.Equal("present", value)
}

func TestCreateAvoidsSameSecondCollision(t *testing.T) {
	must := require.New(t)
	is := assert.New(t)

	dir := t.TempDir()
	dbPath := filepath.Join(dir, "things.db")
	backupsDir := filepath.Join(dir, "backups")
	conn, err := sqlite.OpenConn(dbPath)
	must.NoError(err)
	defer conn.Close()

	now := time.Date(2026, 7, 8, 16, 30, 45, 0, time.UTC)
	first, err := Create(conn, backupsDir, Manual, now)
	must.NoError(err)
	second, err := Create(conn, backupsDir, Manual, now)
	must.NoError(err)

	is.Equal(filepath.Join(backupsDir, "things-20260708T163045Z-manual.db"), first.Path)
	is.Equal(filepath.Join(backupsDir, "things-20260708T163046Z-manual.db"), second.Path)
	is.FileExists(first.Path)
	is.FileExists(second.Path)
}

func TestDue(t *testing.T) {
	now := time.Date(2026, 7, 8, 16, 0, 0, 0, time.UTC)

	tests := []struct {
		name string
		seed []time.Time
		want bool
	}{
		{
			name: "absent",
			want: true,
		},
		{
			name: "newer than interval",
			seed: []time.Time{now.Add(-Interval + time.Minute)},
			want: false,
		},
		{
			name: "older than interval",
			seed: []time.Time{now.Add(-Interval - time.Minute)},
			want: true,
		},
		{
			name: "newest periodic wins",
			seed: []time.Time{now.Add(-4 * time.Hour), now.Add(-time.Hour)},
			want: false,
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			must := require.New(t)
			backupsDir := filepath.Join(t.TempDir(), "backups")
			for _, ts := range tt.seed {
				writeBackupFile(t, backupsDir, ts, Periodic)
			}
			writeBackupFile(t, backupsDir, now.Add(-30*24*time.Hour), Manual)

			got, err := Due(backupsDir, now, Interval)
			must.NoError(err)
			assert.Equal(t, tt.want, got)
		})
	}
}

func TestRunPeriodic(t *testing.T) {
	must := require.New(t)
	is := assert.New(t)

	dir := t.TempDir()
	dbPath := filepath.Join(dir, "things.db")
	backupsDir := filepath.Join(dir, "backups")
	conn, err := sqlite.OpenConn(dbPath)
	must.NoError(err)
	defer conn.Close()

	now := time.Date(2026, 7, 8, 16, 30, 45, 0, time.UTC)
	created, ok, err := RunPeriodic(conn, backupsDir, now, false)
	must.NoError(err)
	is.True(ok)
	is.Equal(filepath.Join(backupsDir, "things-20260708T163045Z-periodic.db"), created.Path)
	is.FileExists(created.Path)

	created, ok, err = RunPeriodic(conn, backupsDir, now.Add(time.Hour), false)
	must.NoError(err)
	is.False(ok)
	is.Empty(created)
	is.Len(currentBackupPaths(t, backupsDir), 1)

	old := writeBackupFile(t, backupsDir, now.Add(-96*time.Hour), Manual)
	created, ok, err = RunPeriodic(conn, backupsDir, now.Add(2*time.Hour), true)
	must.NoError(err)
	is.False(ok)
	is.Empty(created)
	is.Len(currentBackupPaths(t, backupsDir), 1)
	_, err = os.Stat(old)
	is.True(errors.Is(err, os.ErrNotExist), "prune should run even when create is skipped")
}

func TestPrune(t *testing.T) {
	must := require.New(t)
	is := assert.New(t)

	backupsDir := filepath.Join(t.TempDir(), "backups")
	now := time.Date(2026, 7, 8, 12, 0, 0, 0, time.UTC)
	kept := []string{
		writeBackupFile(t, backupsDir, now.Add(-1*time.Hour), Manual),
		writeBackupFile(t, backupsDir, now.Add(-23*time.Hour-59*time.Minute), Periodic),
		writeBackupFile(t, backupsDir, time.Date(2026, 7, 7, 23, 30, 0, 0, time.UTC), Premigrate),
		writeBackupFile(t, backupsDir, time.Date(2026, 7, 7, 3, 0, 0, 0, time.UTC), Manual),
		writeBackupFile(t, backupsDir, time.Date(2026, 7, 6, 22, 0, 0, 0, time.UTC), Manual),
	}
	deletedWant := []string{
		writeBackupFile(t, backupsDir, time.Date(2026, 7, 6, 9, 0, 0, 0, time.UTC), Periodic),
		writeBackupFile(t, backupsDir, now.Add(-72*time.Hour), Manual),
		writeBackupFile(t, backupsDir, now.Add(-96*time.Hour), Premigrate),
	}
	writeUnrelatedFile(t, backupsDir, "notes.txt")

	deletedGot, err := Prune(backupsDir, now)
	must.NoError(err)
	deletedGotPaths := make([]string, len(deletedGot))
	for i, file := range deletedGot {
		deletedGotPaths[i] = file.Path
		is.NotEmpty(file.Reason)
		is.False(file.CreatedAt.IsZero())
	}
	sort.Strings(deletedWant)
	sort.Strings(deletedGotPaths)
	is.Equal(deletedWant, deletedGotPaths)

	for _, path := range kept {
		is.FileExists(path)
	}
	for _, path := range deletedWant {
		_, err := os.Stat(path)
		is.True(errors.Is(err, os.ErrNotExist), "deleted backup should be gone: %s", path)
	}

	survivors := currentBackupPaths(t, backupsDir)
	sort.Strings(kept)
	is.Equal(kept, survivors)
	is.FileExists(filepath.Join(backupsDir, "notes.txt"))
}

func currentBackupPaths(t *testing.T, backupsDir string) []string {
	t.Helper()
	entries, err := os.ReadDir(backupsDir)
	require.NoError(t, err)

	paths := []string{}
	for _, entry := range entries {
		if _, _, ok := parseName(entry.Name()); ok {
			paths = append(paths, filepath.Join(backupsDir, entry.Name()))
		}
	}
	sort.Strings(paths)
	return paths
}

func writeBackupFile(t *testing.T, backupsDir string, ts time.Time, reason Reason) string {
	t.Helper()
	path := filepath.Join(backupsDir, Name(ts, reason))
	require.NoError(t, os.MkdirAll(filepath.Dir(path), 0o755))
	require.NoError(t, os.WriteFile(path, []byte{}, 0o644))
	return path
}

func writeUnrelatedFile(t *testing.T, backupsDir string, name string) {
	t.Helper()
	path := filepath.Join(backupsDir, name)
	require.NoError(t, os.MkdirAll(filepath.Dir(path), 0o755))
	require.NoError(t, os.WriteFile(path, []byte{}, 0o644))
}

func assertNoSidecars(t *testing.T, path string) {
	t.Helper()
	for _, suffix := range []string{"-wal", "-shm"} {
		_, err := os.Stat(path + suffix)
		assert.True(t, errors.Is(err, os.ErrNotExist), "backup must not create %s file", suffix)
	}
}
