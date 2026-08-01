package main

import (
	"context"
	"encoding/json"
	"fmt"
	"path/filepath"
	"testing"
	"time"

	"github.com/michaeldwan/things/internal/backup"
	"github.com/michaeldwan/things/internal/db"
	"github.com/michaeldwan/things/internal/storage"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"zombiezen.com/go/sqlite"
	"zombiezen.com/go/sqlite/sqlitex"
)

func TestRunScopeMutationWithBackupHoldsWriterLock(t *testing.T) {
	ctx := context.Background()
	store := storage.FromDBPath(filepath.Join(t.TempDir(), "things.db"))
	database, err := db.OpenStorage(store, db.WithPeriodicBackup(false))
	require.NoError(t, err)
	t.Cleanup(func() { require.NoError(t, database.Close()) })

	seedConn, err := database.Conn(ctx)
	require.NoError(t, err)
	oldThing, err := db.CreateThing(seedConn, db.CreateParams{
		Title:  "old alpha",
		Scopes: []string{"project:alpha"},
	})
	require.NoError(t, err)
	database.Put(seedConn)

	mutationConn, err := database.Conn(ctx)
	require.NoError(t, err)
	defer database.Put(mutationConn)
	writerConn, err := database.Conn(ctx)
	require.NoError(t, err)
	defer database.Put(writerConn)

	require.NoError(t, sqlitex.ExecuteTransient(writerConn, "PRAGMA busy_timeout = 0", nil))
	blockedChecks := 0
	assertWriterLocked := func() error {
		end, err := sqlitex.ImmediateTransaction(writerConn)
		if err == nil {
			rollback := fmt.Errorf("unexpected writer transaction")
			end(&rollback)
			return fmt.Errorf("concurrent writer acquired the database")
		}
		if sqlite.ErrCode(err) != sqlite.ResultBusy {
			return fmt.Errorf("concurrent writer: %w", err)
		}
		blockedChecks++
		return nil
	}

	backupFile, err := runScopeMutationWithBackup(ctx, database, mutationConn, store, "scope delete",
		func(*sqlite.Conn) error {
			return assertWriterLocked()
		},
		func(conn *sqlite.Conn) error {
			if err := assertWriterLocked(); err != nil {
				return err
			}
			_, err := db.DeleteScope(conn, "project:alpha", false)
			return err
		},
	)
	require.NoError(t, err)
	assert.Equal(t, 2, blockedChecks, "writer lock held before and after backup creation")

	newThing, err := db.CreateThing(writerConn, db.CreateParams{
		Title:  "new alpha",
		Scopes: []string{"project:alpha"},
	})
	require.NoError(t, err, "writer succeeds after scope mutation commits")

	checkConn, err := database.Conn(ctx)
	require.NoError(t, err)
	defer database.Put(checkConn)
	_, err = db.GetThing(checkConn, oldThing.ID)
	require.Error(t, err)
	gotNew, err := db.GetThing(checkConn, newThing.ID)
	require.NoError(t, err)
	assert.Equal(t, "new alpha", gotNew.Title)

	snapshot, err := sqlite.OpenConn(backupFile.Path, sqlite.OpenReadOnly)
	require.NoError(t, err)
	defer snapshot.Close()
	var oldInBackup, newInBackup int
	require.NoError(t, sqlitex.ExecuteTransient(snapshot,
		`SELECT EXISTS(SELECT 1 FROM things WHERE id = ?),
		        EXISTS(SELECT 1 FROM things WHERE id = ?)`,
		&sqlitex.ExecOptions{
			Args: []any{oldThing.ID, newThing.ID},
			ResultFunc: func(stmt *sqlite.Stmt) error {
				oldInBackup = stmt.ColumnInt(0)
				newInBackup = stmt.ColumnInt(1)
				return nil
			},
		},
	))
	assert.Equal(t, 1, oldInBackup)
	assert.Zero(t, newInBackup)
}

func TestBackupFileJSONShape(t *testing.T) {
	file := backup.File{
		Path:      "/tmp/backups/things-20260708T120000Z-manual.db",
		Reason:    backup.Manual,
		CreatedAt: time.Date(2026, 7, 8, 12, 0, 0, 0, time.UTC),
		Size:      123,
	}

	got, err := json.Marshal(file)
	require.NoError(t, err)
	assert.JSONEq(t, `{"path":"/tmp/backups/things-20260708T120000Z-manual.db","reason":"manual","created_at":"2026-07-08T12:00:00Z","size":123}`, string(got))
}
