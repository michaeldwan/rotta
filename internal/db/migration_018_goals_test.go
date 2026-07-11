package db

import (
	"context"
	"path/filepath"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"zombiezen.com/go/sqlite"
	"zombiezen.com/go/sqlite/sqlitex"

	"github.com/michaeldwan/things/internal/id"
)

const migration018 = "018_goals.sql"

// TestMigration018PortsOutcomeConditionsLossless seeds things at v17 with every
// outcome/conditions shape (both, outcome-only, conditions-only, neither, a
// tombstoned row) and asserts migration 018 mints one goal per live thing that
// had text, carrying the originals verbatim under the [MIGRATED …] note. The
// stripped-note round-trip is the losslessness proof: no word is lost in the
// move, and the old columns are left intact for the later cutover.
func TestMigration018PortsOutcomeConditionsLossless(t *testing.T) {
	ctx := context.Background()
	path := filepath.Join(t.TempDir(), "test.db")

	// A verbatim-preservation stress: newlines, unicode, and the note's own em
	// dash inside the payload must survive the strip-the-note round-trip.
	const bothOutcome = "value delivered\nline two ✅"
	const bothConditions = "check A — done\ncheck B"
	const outcomeOnly = "just an outcome, no conditions"
	const conditionsOnly = "just conditions"

	pool := openBefore(t, path, migration018)
	conn, err := pool.Get(ctx)
	require.NoError(t, err)
	exec := func(q string, args ...any) {
		t.Helper()
		require.NoError(t, sqlitex.ExecuteTransient(conn, q, &sqlitex.ExecOptions{Args: args}), "seed %q", q)
	}
	// v17 things: no `type` column; outcome/conditions still present.
	seed := func(id string, outcome, conditions any, deletedAt any) {
		t.Helper()
		exec(`INSERT INTO things (id, title, body, status, outcome, conditions, created_at, updated_at, updated_by, created_by, created_host, updated_host, created_session, updated_session, deleted_at)
			VALUES (?, ?, '', 'observed', ?, ?, 1000, 2000, 'md', 'md', 'host', 'host', 'sess', 'sess', ?)`,
			id, id, outcome, conditions, deletedAt)
	}
	seed("t018both", bothOutcome, bothConditions, nil)
	seed("t018outcome", outcomeOnly, nil, nil)
	seed("t018conditions", nil, conditionsOnly, nil)
	seed("t018emptystr", "", "", nil)                         // empty strings count as "no text"
	seed("t018neither", nil, nil, nil)                        // both NULL
	seed("t018dead", "dead outcome", "dead conditions", 3000) // tombstoned: not ported
	pool.Put(conn)
	require.NoError(t, pool.Close())

	d, err := openWithSchema(path, schemaThrough(t, migration018))
	require.NoError(t, err, "apply migration 018")
	defer d.Close()
	conn, err = d.Conn(ctx)
	require.NoError(t, err)
	defer d.Put(conn)

	// The old columns survive the migration — the cutover leaf drops them later.
	cols := ColumnNames(mustTableColumns(t, conn, "things"))
	assert.Contains(t, cols, "outcome", "things.outcome must remain after 018")
	assert.Contains(t, cols, "conditions", "things.conditions must remain after 018")

	// Goals table shape: the columns the leaf's conditions call out.
	goalCols := ColumnNames(mustTableColumns(t, conn, "goals"))
	for _, c := range []string{"id", "thing_id", "outcome", "verification", "position", "content_version",
		"created_by", "created_session", "created_host", "created_at", "updated_at", "deleted_at"} {
		assert.Contains(t, goalCols, c, "goals must have column %q", c)
	}
	// thing_id carries an ON DELETE CASCADE FK to things.
	assert.Equal(t, "CASCADE", goalThingFKOnDelete(t, conn), "goals.thing_id FK must be ON DELETE CASCADE")

	wrap := func(s string) string { return MigratedGoalNote + "\n\n" + s }

	// t018both: one goal, both fields wrapped, verbatim under the note.
	g := goalFor(t, conn, "t018both")
	assert.Equal(t, 1, g.Position, "first goal on a thing is position 1")
	assert.Equal(t, int64(1), scanInt(t, conn, "SELECT content_version FROM goals WHERE thing_id = 't018both'"),
		"migration 018 seeds content_version at 1 (dropped later by 025)")
	assert.Equal(t, wrap(bothOutcome), g.Outcome)
	assert.Equal(t, wrap(bothConditions), g.Verification)
	// Losslessness: strip the note and the original returns verbatim.
	assert.Equal(t, bothOutcome, stripNote(t, g.Outcome))
	assert.Equal(t, bothConditions, stripNote(t, g.Verification))
	// Provenance carried from the source thing, not a fresh clock.
	assert.Equal(t, "md", g.CreatedBy)
	assert.Equal(t, "sess", g.CreatedSession)
	assert.Equal(t, "host", g.CreatedHost)

	// t018outcome: outcome wrapped, verification empty (no conditions text).
	g = goalFor(t, conn, "t018outcome")
	assert.Equal(t, wrap(outcomeOnly), g.Outcome)
	assert.Empty(t, g.Verification, "no conditions -> empty verification, not a wrapped empty")

	// t018conditions: verification wrapped, outcome empty (no outcome text).
	g = goalFor(t, conn, "t018conditions")
	assert.Empty(t, g.Outcome, "no outcome -> empty outcome, not a wrapped empty")
	assert.Equal(t, wrap(conditionsOnly), g.Verification)

	// Things with neither (empty strings or NULL) and the tombstoned thing get no goal.
	assert.Equal(t, int64(0), scanInt(t, conn, `SELECT COUNT(*) FROM goals WHERE thing_id = 't018emptystr'`), "empty-string outcome/conditions -> zero goals")
	assert.Equal(t, int64(0), scanInt(t, conn, `SELECT COUNT(*) FROM goals WHERE thing_id = 't018neither'`), "NULL outcome/conditions -> zero goals")
	assert.Equal(t, int64(0), scanInt(t, conn, `SELECT COUNT(*) FROM goals WHERE thing_id = 't018dead'`), "tombstoned thing -> not ported")

	// Exactly one goal per ported thing — 1:1, no fan-out.
	assert.Equal(t, int64(3), scanInt(t, conn, `SELECT COUNT(*) FROM goals`), "one goal per live thing with text")

	// The goal id is the deterministic remap of the thing id, so independent
	// installs mint identical ids.
	assert.Equal(t, id.Remap("t018both"), goalFor(t, conn, "t018both").ID)

	assert.Equal(t, int64(0), scanInt(t, conn, `SELECT COUNT(*) FROM pragma_foreign_key_check`), "migration 018 must not leave FK orphans")
}

func mustTableColumns(t *testing.T, conn *sqlite.Conn, table string) []ColumnInfo {
	t.Helper()
	cols, err := TableColumns(conn, table)
	require.NoError(t, err, "table_info(%s)", table)
	return cols
}

// goalFor reads a thing's goals straight off the base goals table, not via
// GetGoals — this test pins the schema at exactly migration 018, where the
// goals_current view GetGoals reads doesn't exist yet (it lands in 019).
func goalFor(t *testing.T, conn *sqlite.Conn, thingID string) Goal {
	t.Helper()
	var goals []Goal
	require.NoError(t, Query(conn,
		"SELECT "+goalColumns+" FROM goals WHERE thing_id = ? AND deleted_at IS NULL ORDER BY position, id",
		func(stmt *sqlite.Stmt) error {
			goals = append(goals, scanGoal(stmt))
			return nil
		},
		thingID,
	))
	require.Len(t, goals, 1, "thing %s must have exactly one goal", thingID)
	return goals[0]
}

// stripNote removes the [MIGRATED …] note prefix and the "\n\n" separator,
// returning the verbatim original text the port carried.
func stripNote(t *testing.T, s string) string {
	t.Helper()
	prefix := MigratedGoalNote + "\n\n"
	require.True(t, len(s) >= len(prefix) && s[:len(prefix)] == prefix, "goal text must start with the MIGRATED note: %q", s)
	return s[len(prefix):]
}

// goalThingFKOnDelete returns the on_delete action of goals.thing_id's foreign
// key (expected "CASCADE").
func goalThingFKOnDelete(t *testing.T, conn *sqlite.Conn) string {
	t.Helper()
	var action string
	require.NoError(t, sqlitex.ExecuteTransient(conn,
		`SELECT "on_delete" FROM pragma_foreign_key_list('goals') WHERE "from" = 'thing_id'`,
		&sqlitex.ExecOptions{ResultFunc: func(stmt *sqlite.Stmt) error {
			action = stmt.ColumnText(0)
			return nil
		}}))
	return action
}
