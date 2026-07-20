package db

import (
	"context"
	"fmt"
	"path/filepath"
	"strings"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"zombiezen.com/go/sqlite"
	"zombiezen.com/go/sqlite/sqlitex"
)

const migration028 = "028_drop_host_columns.sql"

func TestMigration028DropsHostWithoutChangingRows(t *testing.T) {
	ctx := context.Background()
	path := filepath.Join(t.TempDir(), "test.db")

	pool := openBefore(t, path, migration028)
	conn, err := pool.Get(ctx)
	require.NoError(t, err)
	exec := func(q string, args ...any) {
		t.Helper()
		require.NoError(t, sqlitex.ExecuteTransient(conn, q, &sqlitex.ExecOptions{Args: args}))
	}
	exec(`INSERT INTO things
		(id, title, body, status, created_at, updated_at, updated_by, subtype, deleted_at, deleted_by,
		 priority, created_by, created_host, updated_host, created_session, updated_session, scopes)
		VALUES
		('thing-live', 'live title', 'live body', 'planned', 1000, 2000, 'live updater', 'task', NULL, NULL,
		 1, 'live creator', 'live-create-host', 'live-update-host', 'live-create-session', 'live-update-session', '["project:live"]'),
		('thing-deleted', 'deleted title', 'deleted body', 'canceled', 3000, 4000, 'deleted updater', 'issue', 4500, 'deleter',
		 -1, 'deleted creator', 'deleted-create-host', 'deleted-update-host', 'deleted-create-session', 'deleted-update-session', '["project:deleted"]')`)
	liveDigest := ContentDigest("live outcome", "live verification")
	deletedDigest := ContentDigest("deleted outcome", "deleted verification")
	exec(`INSERT INTO goals
		(id, thing_id, outcome, verification, position, created_at, created_by, created_session, created_host,
		 updated_at, updated_by, deleted_at, content_digest)
		VALUES
		('goal-live', 'thing-live', 'live outcome', 'live verification', 1, 1100, 'live creator', 'live-create-session', 'live-goal-host',
		 2100, 'live updater', NULL, ?),
		('goal-deleted', 'thing-deleted', 'deleted outcome', 'deleted verification', 2, 3100, 'deleted creator', 'deleted-create-session', 'deleted-goal-host',
		 4100, 'deleted updater', 4600, ?)`, liveDigest, deletedDigest)
	exec(`INSERT INTO stamps
		(id, goal_id, verdict, note, actor, session, host, created_at, deleted_at, write_order, bound_digest)
		VALUES
		('stamp-live', 'goal-live', 'approved', 'live check', 'live reviewer', 'live-review-session', 'live-stamp-host', 2200, NULL, 7, ?),
		('stamp-deleted', 'goal-deleted', 'rejected', 'deleted check', 'deleted reviewer', 'deleted-review-session', 'deleted-stamp-host', 4200, 4700, 8, ?)`, liveDigest, deletedDigest)
	before := migration028DataSnapshot(t, conn)
	pool.Put(conn)
	require.NoError(t, pool.Close())

	database, err := openWithSchema(path, schemaThrough(t, migration028))
	require.NoError(t, err)
	conn, err = database.Conn(ctx)
	require.NoError(t, err)

	after := migration028DataSnapshot(t, conn)
	assert.Equal(t, before, after, "migration must preserve every non-host value, including tombstones")

	for _, table := range []string{"things", "goals", "stamps"} {
		columns := ColumnNames(mustTableColumns(t, conn, table))
		assert.NotContains(t, columns, "host", table)
		assert.NotContains(t, columns, "created_host", table)
		assert.NotContains(t, columns, "updated_host", table)
	}
	assert.Equal(t, int64(0), scanInt(t, conn,
		`SELECT COUNT(*) FROM sqlite_master WHERE sql LIKE '%host%'`))
	assert.Equal(t, int64(2), scanInt(t, conn, `SELECT COUNT(*) FROM things`))
	assert.Equal(t, int64(2), scanInt(t, conn, `SELECT COUNT(*) FROM goals`))
	assert.Equal(t, int64(2), scanInt(t, conn, `SELECT COUNT(*) FROM stamps`))
	database.Put(conn)
	require.NoError(t, database.Close())

	// Reopen at the full current schema for the GetThing-based assertions below:
	// it reads the things_frontier view and the claims table (added in 030), so
	// it needs the full chain applied, the way migration022's test does for the
	// same reason. This is a fresh Open, not a schemaThrough snapshot, since the
	// snapshot-equality assertion above only holds one migration hop past the
	// seed — status='planned' collapses to 'observed' once 031 runs, then
	// renames to 'open' once 038 runs.
	full, err := Open(path)
	require.NoError(t, err, "apply the rest of the migration chain")
	defer full.Close()
	conn, err = full.Conn(ctx)
	require.NoError(t, err)
	defer full.Put(conn)

	thing, err := GetThing(conn, "thing-live")
	require.NoError(t, err)
	assert.Equal(t, "live creator", thing.CreatedBy)
	assert.Equal(t, "live-create-session", thing.CreatedSession)
	assert.Equal(t, "live creator · live-create-session", thing.CreatedIdentity)
	require.Len(t, thing.Goals, 1)
	assert.Equal(t, "live reviewer", thing.Goals[0].StampActor)
	assert.Equal(t, "live-review-session", thing.Goals[0].StampSession)
	assert.Equal(t, "approved", thing.Goals[0].State)
}

func migration028DataSnapshot(t *testing.T, conn *sqlite.Conn) map[string][]string {
	t.Helper()
	hostColumns := map[string]bool{
		"host":         true,
		"created_host": true,
		"updated_host": true,
	}
	out := make(map[string][]string, 3)
	for _, table := range []string{"things", "goals", "stamps"} {
		columns := ColumnNames(mustTableColumns(t, conn, table))
		selected := make([]string, 0, len(columns))
		for _, column := range columns {
			if !hostColumns[column] {
				selected = append(selected, column)
			}
		}
		quoted := make([]string, len(selected))
		for i, column := range selected {
			quoted[i] = "quote(" + QuoteIdent(column) + ")"
		}
		query := fmt.Sprintf(
			"SELECT %s FROM %s ORDER BY id",
			strings.Join(quoted, ", "),
			QuoteIdent(table),
		)
		require.NoError(t, sqlitex.ExecuteTransient(conn, query, &sqlitex.ExecOptions{
			ResultFunc: func(stmt *sqlite.Stmt) error {
				values := make([]string, len(selected))
				for i, column := range selected {
					values[i] = column + "=" + stmt.ColumnText(i)
				}
				out[table] = append(out[table], strings.Join(values, ","))
				return nil
			},
		}), "snapshot %s", table)
	}
	return out
}

func TestMigration028SchemaHasNoHostReferences(t *testing.T) {
	_, conn := connForTest(t)
	var definitions []string
	require.NoError(t, Query(conn,
		`SELECT sql FROM sqlite_master WHERE sql LIKE '%host%' ORDER BY name`,
		func(stmt *sqlite.Stmt) error {
			definitions = append(definitions, stmt.ColumnText(0))
			return nil
		},
	))
	assert.Empty(t, definitions)
}
