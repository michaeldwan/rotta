package db

import (
	"context"
	"encoding/json"
	"path/filepath"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"zombiezen.com/go/sqlite"
	"zombiezen.com/go/sqlite/sqlitemigration"
	"zombiezen.com/go/sqlite/sqlitex"
)

func TestAppendChangeThingRoundTrip(t *testing.T) {
	_, conn := connForTest(t)

	c := Change{
		SubjectKind: "thing",
		ThingID:     "01abc",
		Actor:       "tester",
		Op:          "create",
		Diff:        json.RawMessage(`{"fields":{"title":{"old":null,"new":"x"}}}`),
		Message:     "spawned",
		Context:     json.RawMessage(`{"cwd":"/tmp"}`),
	}
	require.NoError(t, WithTx(conn, func() error { return AppendChange(conn, c) }), "AppendChange")

	got, err := GetChangesForThing(conn, "01abc")
	require.NoError(t, err, "GetChangesForThing")
	require.Len(t, got, 1)
	g := got[0]
	assert.Equal(t, "thing", g.SubjectKind, "scan mismatch: %+v", g)
	assert.Equal(t, "01abc", g.ThingID, "scan mismatch: %+v", g)
	assert.Equal(t, "create", g.Op, "scan mismatch: %+v", g)
	assert.Equal(t, "tester", g.Actor, "scan mismatch: %+v", g)
	assert.Equal(t, "spawned", g.Message, "scan mismatch: %+v", g)
	assert.Equal(t, string(c.Diff), string(g.Diff))
	assert.Equal(t, string(c.Context), string(g.Context))
	assert.NotEmpty(t, g.ID, "expected auto-filled ID and CreatedAt, got %+v", g)
	assert.NotEmpty(t, g.CreatedAt, "expected auto-filled ID and CreatedAt, got %+v", g)
}

func TestAppendChangeEdgeRoundTrip(t *testing.T) {
	_, conn := connForTest(t)

	c := Change{
		SubjectKind:  "edge",
		EdgeSourceID: "src",
		EdgeTargetID: "tgt",
		EdgeType:     "child_of",
		Actor:        "tester",
		Op:           "link",
	}
	require.NoError(t, WithTx(conn, func() error { return AppendChange(conn, c) }), "AppendChange")

	got, err := GetChangesForEdge(conn, "src", "tgt", "child_of")
	require.NoError(t, err, "GetChangesForEdge")
	require.Len(t, got, 1)
	g := got[0]
	assert.Equal(t, "edge", g.SubjectKind, "scan mismatch: %+v", g)
	assert.Equal(t, "src", g.EdgeSourceID, "scan mismatch: %+v", g)
	assert.Equal(t, "tgt", g.EdgeTargetID, "scan mismatch: %+v", g)
	assert.Equal(t, "child_of", g.EdgeType, "scan mismatch: %+v", g)
	assert.Equal(t, "link", g.Op, "scan mismatch: %+v", g)
	assert.Empty(t, g.ThingID, "ThingID should be empty for edge subject, got %q", g.ThingID)
}

func TestAppendChangeValidation(t *testing.T) {
	_, conn := connForTest(t)

	cases := []struct {
		name string
		c    Change
	}{
		{"missing thing_id", Change{SubjectKind: "thing", Op: "create"}},
		{"thing with edge fields", Change{SubjectKind: "thing", ThingID: "x", EdgeSourceID: "s", Op: "create"}},
		{"missing edge fields", Change{SubjectKind: "edge", EdgeSourceID: "s", Op: "link"}},
		{"edge with thing_id", Change{SubjectKind: "edge", ThingID: "x", EdgeSourceID: "s", EdgeTargetID: "t", EdgeType: "child_of", Op: "link"}},
		{"bad subject_kind", Change{SubjectKind: "wat", ThingID: "x", Op: "create"}},
		{"bad op", Change{SubjectKind: "thing", ThingID: "x", Op: "destroy"}},
		{"invalid diff JSON", Change{SubjectKind: "thing", ThingID: "x", Op: "create", Diff: json.RawMessage("not json")}},
		{"invalid context JSON", Change{SubjectKind: "thing", ThingID: "x", Op: "create", Context: json.RawMessage("{")}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			err := WithTx(conn, func() error { return AppendChange(conn, tc.c) })
			assert.Error(t, err, "expected error, got nil")
		})
	}
}

// TestAppendChangeCheckConstraint forces a violation past the Go validator by
// inserting directly, to prove the SQL CHECK constraint actually rejects bad
// shapes (defense in depth — Go validation might be loosened in the future).
func TestAppendChangeCheckConstraint(t *testing.T) {
	_, conn := connForTest(t)

	err := sqlitex.ExecuteTransient(conn,
		"INSERT INTO changes (id, subject_kind, thing_id, edge_source_id, actor, op, diff, message, context, created_at) "+
			"VALUES ('x', 'thing', 'tid', 'src-not-allowed', '', 'create', '{}', '', '{}', 0)",
		nil)
	require.Error(t, err, "expected CHECK constraint violation, got nil")
}

func TestGetChangesOrdering(t *testing.T) {
	_, conn := connForTest(t)

	// Insert 50 changes for the same thing in one transaction. Many will share
	// a millisecond timestamp; ULID monotonicity within a process must provide
	// stable ordering.
	const n = 50
	require.NoError(t, WithTx(conn, func() error {
		for range n {
			if err := AppendChange(conn, Change{
				SubjectKind: "thing", ThingID: "ord", Op: "update",
			}); err != nil {
				return err
			}
		}
		return nil
	}), "AppendChange loop")

	got, err := GetChangesForThing(conn, "ord")
	require.NoError(t, err, "GetChangesForThing")
	require.Len(t, got, n)
	for i := 1; i < n; i++ {
		// (created_at, id) lex-order: created_at strings are fixed-width ISO8601,
		// so a string compare matches numeric order. IDs are ULIDs, lex-sortable.
		require.LessOrEqual(t, got[i-1].CreatedAt, got[i].CreatedAt, "created_at out of order at %d: %q > %q", i, got[i-1].CreatedAt, got[i].CreatedAt)
		if got[i-1].CreatedAt == got[i].CreatedAt {
			require.Less(t, got[i-1].ID, got[i].ID, "id tiebreak failed at %d: %q >= %q", i, got[i-1].ID, got[i].ID)
		}
	}
}

func TestMigration003PreservesRowCounts(t *testing.T) {
	// Open with only 001+002 applied, populate, then re-open with full schema
	// (which adds 003) and check row counts on existing tables are unchanged.
	migrationNames := []string{"migrations/001_initial_schema.sql", "migrations/002_sync_foundations.sql"}
	var migs []string
	for _, n := range migrationNames {
		b, err := migrationFiles.ReadFile(n)
		require.NoError(t, err, "read %s", n)
		migs = append(migs, string(b))
	}

	path := filepath.Join(t.TempDir(), "test.db")
	pool := sqlitemigration.NewPool(path, sqlitemigration.Schema{
		Migrations: migs,
		MigrationOptions: []*sqlitemigration.MigrationOptions{
			nil,
			{DisableForeignKeys: true},
		},
	}, sqlitemigration.Options{PoolSize: 1, PrepareConn: prepareConn})

	ctx := context.Background()
	conn, err := pool.Get(ctx)
	require.NoError(t, err, "Get")

	mustExec := func(q string, args ...any) {
		t.Helper()
		require.NoError(t, sqlitex.ExecuteTransient(conn, q, &sqlitex.ExecOptions{Args: args}), "exec %q", q)
	}
	const tsMs = int64(1735689600000)
	mustExec("INSERT INTO things (id, title, body, status, created_at, updated_at, updated_by) VALUES (?, ?, '', 'observed', ?, ?, 'tester')",
		"thing-a", "A", tsMs, tsMs)
	mustExec("INSERT INTO things (id, title, body, status, created_at, updated_at, updated_by) VALUES (?, ?, '', 'observed', ?, ?, 'tester')",
		"thing-b", "B", tsMs, tsMs)
	mustExec("INSERT INTO properties (thing_id, key, value, updated_at, updated_by) VALUES (?, ?, ?, ?, 'tester')",
		"thing-a", "priority", `"high"`, tsMs)
	mustExec("INSERT INTO edges (source_id, target_id, type, reason, created_at, created_by, updated_at, updated_by) VALUES (?, ?, 'child_of', NULL, ?, 'tester', ?, 'tester')",
		"thing-a", "thing-b", tsMs, tsMs)

	pool.Put(conn)
	pool.Close()

	// Re-open with the full production schema (applies 003).
	db, err := Open(path)
	require.NoError(t, err, "Open after 003")
	defer db.Close()
	conn, err = db.Conn(ctx)
	require.NoError(t, err, "Conn")
	defer db.Put(conn)

	assertCount := func(table string, want int) {
		t.Helper()
		var got int
		require.NoError(t, QueryRow(conn, "SELECT COUNT(*) FROM "+table, func(stmt *sqlite.Stmt) error {
			got = int(stmt.ColumnInt64(0))
			return nil
		}), "count %s", table)
		assert.Equal(t, want, got, "count(%s) = %d, want %d", table, got, want)
	}
	assertCount("things", 2)
	assertCount("properties", 1)
	assertCount("edges", 1)
	assertCount("changes", 0)
}
