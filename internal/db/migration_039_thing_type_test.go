package db

import (
	"context"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"zombiezen.com/go/sqlite"
	"zombiezen.com/go/sqlite/sqlitex"
)

const migration039 = "039_thing_type.sql"

// TestMigration039BackfillsThingType seeds a pre-039 store shaped like the real
// one — terminal rows, a nested tree, goal-carrying and goalless children, live
// and terminal subtype='plan' containers, a tombstoned thing, a thing whose only
// goal is tombstoned, and two scopes — then applies 039 and walks the backfill.
//
// A flat happy-path fixture would pass on a backfill that ignored goals, ignored
// subtype, or skipped terminal and deleted rows, so each of those shapes is
// seeded explicitly.
func TestMigration039BackfillsThingType(t *testing.T) {
	ctx := context.Background()
	path := filepath.Join(t.TempDir(), "test.db")

	pool := openBefore(t, path, migration039)
	conn, err := pool.Get(ctx)
	require.NoError(t, err)
	exec := func(q string, args ...any) {
		t.Helper()
		require.NoError(t, sqlitex.ExecuteTransient(conn, q, &sqlitex.ExecOptions{Args: args}), "seed %q", q)
	}

	// seedThing writes one row with an explicit updated stamp, so the rebuild's
	// verbatim-copy claim is checkable per row.
	seedThing := func(id, status string, subtype any, scopes string, deletedAt any) {
		t.Helper()
		exec(`INSERT INTO things (id, title, body, status, subtype, scopes, deleted_at, created_at, updated_at, updated_by, created_by, created_session, updated_session)
			VALUES (?, ?, 'body', ?, ?, ?, ?, 1000, 2000, 'actor-'||?, 'seeder', 'sess-c', 'sess-u')`,
			id, id, status, subtype, scopes, deletedAt, id)
	}
	seedGoal := func(goalID, thingID string, deletedAt any) {
		t.Helper()
		exec(`INSERT INTO goals (id, thing_id, outcome, verification, position, deleted_at, created_at, updated_at, created_by, updated_by)
			VALUES (?, ?, 'ship it', 'run the check', 1, ?, 1000, 1000, 'seeder', 'seeder')`, goalID, thingID, deletedAt)
	}
	link := func(child, parent string) {
		t.Helper()
		exec(`INSERT INTO edges (source_id, target_id, type, created_at, created_by, updated_at, updated_by)
			VALUES (?, ?, 'child_of', 1000, 'seeder', 1000, 'seeder')`, child, parent)
	}

	const scopeA = `["git:github.com/acme/a"]`
	const scopeB = `["git:github.com/acme/b"]`

	// Scope A: a live subtype='plan' container with a goal-carrying child, a
	// goalless child, and a done child. The container's own goal is live.
	seedThing("t039plan", "open", "plan", scopeA, nil)
	seedGoal("g039plan", "t039plan", nil)
	seedThing("t039childgoal", "open", nil, scopeA, nil)
	seedGoal("g039child", "t039childgoal", nil)
	seedThing("t039childbare", "open", nil, scopeA, nil)
	seedThing("t039childdone", "done", nil, scopeA, nil)
	link("t039childgoal", "t039plan")
	link("t039childbare", "t039plan")
	link("t039childdone", "t039plan")
	// A grandchild, so the fixture nests more than one level.
	seedThing("t039grandchild", "open", nil, scopeA, nil)
	link("t039grandchild", "t039childgoal")

	// Scope B: a terminal subtype='plan' container (its label still counts), a
	// canceled goalless row, a row keeping a non-plan subtype, a row whose only
	// goal is tombstoned, and a tombstoned row.
	seedThing("t039planterm", "done", "plan", scopeB, nil)
	seedThing("t039canceled", "canceled", nil, scopeB, nil)
	seedThing("t039bug", "open", "bug", scopeB, nil)
	seedThing("t039deadgoal", "open", nil, scopeB, nil)
	seedGoal("g039dead", "t039deadgoal", 1500)
	seedThing("t039tombstoned", "open", "plan", scopeB, 1500)

	// One row with every column set to a distinct non-default value, so the
	// snapshot comparison below has something to catch a swap with. seedThing
	// leaves priority and deleted_by at their defaults, and two columns holding
	// the same value can be transposed invisibly.
	exec(`INSERT INTO things (id, title, body, status, subtype, scopes, deleted_at, deleted_by,
		priority, created_at, updated_at, updated_by, created_by, created_session, updated_session)
		VALUES ('t039allcols', 'distinct title', 'distinct body', 'canceled', 'chore', ?, 1600, 'deleter',
		1, 1111, 2222, 'updater', 'creator', 'sess-create', 'sess-update')`, scopeB)

	// Snapshot the pre-039 table. The rebuild is a positional INSERT…SELECT over
	// sixteen columns, and the old table is dropped in the same migration — one
	// column inserted or reordered in the wrong place in either list silently
	// rewrites every row's title or body to a neighbour's value, unrecoverably.
	// Comparing against a snapshot covers every pre-039 column without naming
	// one, so an edit to either of 039's column lists can't slip past the gap
	// between what the rebuild copies and what this test happens to check.
	exec(`CREATE TABLE snap039 AS SELECT * FROM things`)

	pool.Put(conn)
	require.NoError(t, pool.Close())

	d, err := Open(path)
	require.NoError(t, err, "apply migration 039")
	defer d.Close()
	conn, err = d.Conn(ctx)
	require.NoError(t, err)
	defer d.Put(conn)

	// --- the backfill rule, row by row ---
	for id, want := range map[string]string{
		// plan: a live goal, or subtype='plan' — including on terminal and
		// tombstoned rows, which the rebuild carries through like any other.
		"t039plan":       "plan",
		"t039childgoal":  "plan",
		"t039planterm":   "plan",
		"t039tombstoned": "plan",
		// observation: everything else. No stored row becomes a task.
		"t039childbare":  "observation",
		"t039childdone":  "observation",
		"t039grandchild": "observation",
		"t039canceled":   "observation",
		"t039bug":        "observation",
		// A tombstoned goal is not a live goal.
		"t039deadgoal": "observation",
	} {
		assert.Equal(t, want, migratedStringColumn(t, conn, "type", id), "backfilled type for %s", id)
	}

	assert.Equal(t, int64(0), scanInt(t, conn, `SELECT COUNT(*) FROM things WHERE type = 'task'`),
		"no stored row becomes a task")
	assert.Equal(t, int64(4), scanInt(t, conn, `SELECT COUNT(*) FROM things WHERE type = 'plan'`))
	assert.Equal(t, int64(7), scanInt(t, conn, `SELECT COUNT(*) FROM things WHERE type = 'observation'`))

	// --- subtype='plan' is cleared to NULL, every other label survives ---
	assert.Equal(t, int64(0), scanInt(t, conn, `SELECT COUNT(*) FROM things WHERE subtype = 'plan'`),
		"the plan label is redundant with the column")
	// NULL, not '': subtype is nullable, and an empty string would answer
	// `subtype IS NULL` differently from a cleared row.
	assert.Equal(t, int64(0), scanInt(t, conn, `SELECT COUNT(*) FROM things WHERE subtype = ''`),
		"cleared subtypes are NULL, not empty strings")
	assert.Equal(t, "", migratedSubtype(t, conn, "t039plan"))
	assert.Equal(t, "", migratedSubtype(t, conn, "t039planterm"))
	assert.Equal(t, "bug", migratedSubtype(t, conn, "t039bug"), "a freeform subtype is untouched")

	// --- the rebuild is a transform, not a write ---
	// Every pre-039 column except subtype (deliberately cleared above) must come
	// back byte for byte. Built from the snapshot's own column list, so a column
	// added to things later is covered without editing this test.
	assert.Equal(t, int64(0), scanInt(t, conn, carriedColumnsMismatchSQL(t, conn, "subtype")),
		"the rebuild copies every pre-039 column verbatim")
	assert.Equal(t, scanInt(t, conn, `SELECT COUNT(*) FROM snap039`),
		scanInt(t, conn, `SELECT COUNT(*) FROM things`),
		"the rebuild drops no rows")
	assert.Equal(t, int64(1500), scanInt(t, conn, `SELECT deleted_at FROM things WHERE id = 't039tombstoned'`),
		"a tombstone stays a tombstone")

	// --- the fresh DDL carries the current status default, not 017's stale one ---
	require.NoError(t, sqlitex.ExecuteTransient(conn,
		`INSERT INTO things (id, title, type, created_at, updated_at) VALUES ('t039default', 'default status', 'observation', 3000, 3000)`, nil))
	assert.Equal(t, "open", migratedStatus(t, conn, "t039default"),
		"the rebuilt status column defaults to the current create default")

	// --- the dropped-and-recreated views still derive ---
	// t039plan has a live goal but an open child, so it reads blocked; the
	// goalless child mirrors its status. Both exercise things_frontier, and the
	// row set proves the rebuild didn't sever things_live.
	plan, err := GetThing(conn, "t039plan")
	require.NoError(t, err)
	assert.Equal(t, TypePlan, plan.Type, "the scanned Thing carries the backfilled type")
	assert.Equal(t, FrontierBlocked, plan.Frontier, "things_frontier survives the rebuild")

	bare, err := GetThing(conn, "t039childbare")
	require.NoError(t, err)
	assert.Equal(t, Frontier("open"), bare.Frontier, "a goalless thing still mirrors its status")

	// Both scopes still list, so the rebuild preserved the scope column's
	// contents and the roots query still resolves.
	roots, err := ListRootThings(conn, []string{"git:github.com/acme/b"})
	require.NoError(t, err)
	require.Len(t, roots, 4, "scope B's live rows are all roots; the tombstoned one is not")

	assert.Equal(t, TargetSchemaVersion(), int(scanInt(t, conn, "PRAGMA user_version")))
}

// carriedColumnsMismatchSQL builds a query counting rows where any column the
// migration was supposed to copy verbatim differs between the pre-migration
// snapshot (snap039) and the rebuilt things table. The column list comes from
// the snapshot itself, so the columns 039 adds are naturally excluded — the
// snapshot is frozen at the pre-039 schema, which is exactly the set 039 is
// supposed to carry through untouched. skip names the columns the migration
// deliberately rewrites. `IS NOT` rather than `!=` so a
// NULL on one side and a value on the other counts as a mismatch.
func carriedColumnsMismatchSQL(t *testing.T, conn *sqlite.Conn, skip ...string) string {
	t.Helper()
	var preds []string
	require.NoError(t, sqlitex.ExecuteTransient(conn, "PRAGMA table_info(snap039)", &sqlitex.ExecOptions{
		ResultFunc: func(stmt *sqlite.Stmt) error {
			col := stmt.ColumnText(1)
			if col == "id" || slices.Contains(skip, col) {
				return nil
			}
			preds = append(preds, "t."+col+" IS NOT s."+col)
			return nil
		},
	}))
	require.NotEmpty(t, preds, "snap039 must exist and carry columns to compare")
	return "SELECT COUNT(*) FROM things t JOIN snap039 s USING (id) WHERE " + strings.Join(preds, " OR ")
}
