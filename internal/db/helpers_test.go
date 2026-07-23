package db

import (
	"context"
	"errors"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"zombiezen.com/go/sqlite"
	"zombiezen.com/go/sqlite/sqlitex"
)

// scanInt reads a single integer column.
func scanInt(t *testing.T, conn *sqlite.Conn, query string, args ...any) int64 {
	t.Helper()
	var out int64
	require.NoError(t, sqlitex.ExecuteTransient(conn, query, &sqlitex.ExecOptions{
		Args:       args,
		ResultFunc: func(stmt *sqlite.Stmt) error { out = stmt.ColumnInt64(0); return nil },
	}))
	return out
}

func connForTest(t *testing.T) (*DB, *sqlite.Conn) {
	t.Helper()
	db := openTestDB(t)
	conn, err := db.Conn(context.Background())
	require.NoError(t, err, "Conn")
	t.Cleanup(func() { db.Put(conn) })
	return db, conn
}

// mkTask creates a task and links it under parentID in ONE transaction — the
// only legal way to author a task, since invariant 2 refuses a root task and
// the link can't name the id until the create has run. It is the Go-test shape
// of the `new` + `link` apply batch agents use.
func mkTask(t *testing.T, conn *sqlite.Conn, title, parentID string) Thing {
	t.Helper()
	var task Thing
	err := WithTx(conn, func() error {
		var err error
		task, err = CreateThing(conn, CreateParams{Title: title, Type: TypeTask})
		if err != nil {
			return err
		}
		_, err = CreateEdge(conn, task.ID, parentID, CreateEdgeParams{Type: EdgeTypeChildOf})
		return err
	})
	require.NoErrorf(t, err, "mkTask(%s)", title)
	return task
}

// stampFirstGoalApproved stamps thing's one goal approved and re-fetches, the
// shared shape every "make this thing ready" test fixture needs since the
// ready gate requires a live goal be reviewed, not just declared.
func stampFirstGoalApproved(t *testing.T, conn *sqlite.Conn, thing Thing) Thing {
	t.Helper()
	require.Len(t, thing.Goals, 1, "stampFirstGoalApproved(%s): expected exactly one goal", thing.Title)
	_, err := CreateStamp(conn, thing.Goals[0].ID, CreateStampParams{Verdict: VerdictApproved})
	require.NoErrorf(t, err, "CreateStamp(%s)", thing.Title)
	thing, err = GetThing(conn, thing.ID)
	require.NoErrorf(t, err, "GetThing(%s) after stamp", thing.Title)
	return thing
}

// stampFirstGoalAchieved stamps thing's one goal achieved and re-fetches — the
// shared shape for a "reviewable" fixture: reviewable needs every own goal
// actually achieved, not just approved.
//
// Callers commonly chain this right after stampFirstGoalApproved on the same
// goal (e.g. mkReady then stampFirstGoalAchieved). CreateStamp assigns a
// monotonic write_order, so the second stamp wins even when both writes share
// a millisecond.
func stampFirstGoalAchieved(t *testing.T, conn *sqlite.Conn, thing Thing) Thing {
	t.Helper()
	require.Len(t, thing.Goals, 1, "stampFirstGoalAchieved(%s): expected exactly one goal", thing.Title)
	_, err := CreateStamp(conn, thing.Goals[0].ID, CreateStampParams{Verdict: VerdictAchieved})
	require.NoErrorf(t, err, "CreateStamp(%s)", thing.Title)
	thing, err = GetThing(conn, thing.ID)
	require.NoErrorf(t, err, "GetThing(%s) after stamp", thing.Title)
	return thing
}

func TestExecAndQueryRow(t *testing.T) {
	_, conn := connForTest(t)

	// Insert a thing.
	err := Exec(conn,
		"INSERT INTO things (id, title, body, status, type, created_at, updated_at) VALUES (?, ?, ?, ?, 'observation', ?, ?)",
		"thing-1", "Test Thing", "A body", "open", int64(1735689600000), int64(1735689600000),
	)
	require.NoError(t, err, "Exec INSERT")

	// Read it back.
	var id, title, body, status string
	err = QueryRow(conn,
		"SELECT id, title, body, status FROM things WHERE id = ?",
		func(stmt *sqlite.Stmt) error {
			id = stmt.ColumnText(0)
			title = stmt.ColumnText(1)
			body = stmt.ColumnText(2)
			status = stmt.ColumnText(3)
			return nil
		},
		"thing-1",
	)
	require.NoError(t, err, "QueryRow")
	assert.Equal(t, "thing-1", id)
	assert.Equal(t, "Test Thing", title)
	assert.Equal(t, "A body", body)
	assert.Equal(t, "open", status)
}

func TestQueryRowNoRows(t *testing.T) {
	_, conn := connForTest(t)

	called := false
	err := QueryRow(conn,
		"SELECT id FROM things WHERE id = ?",
		func(stmt *sqlite.Stmt) error {
			called = true
			return nil
		},
		"nonexistent",
	)
	require.NoError(t, err, "QueryRow")
	assert.False(t, called, "scan was called for nonexistent row")
}

func TestQueryMultipleRows(t *testing.T) {
	_, conn := connForTest(t)

	// Insert two things.
	for _, id := range []string{"thing-1", "thing-2"} {
		err := Exec(conn,
			"INSERT INTO things (id, title, type, created_at, updated_at) VALUES (?, ?, 'observation', ?, ?)",
			id, "Title "+id, int64(1735689600000), int64(1735689600000),
		)
		require.NoError(t, err, "Exec INSERT %s", id)
	}

	// Query all things.
	var ids []string
	err := Query(conn,
		"SELECT id FROM things ORDER BY id",
		func(stmt *sqlite.Stmt) error {
			ids = append(ids, stmt.ColumnText(0))
			return nil
		},
	)
	require.NoError(t, err, "Query")
	assert.Equal(t, []string{"thing-1", "thing-2"}, ids)
}

func TestExecUpdate(t *testing.T) {
	_, conn := connForTest(t)

	// Insert then update.
	err := Exec(conn,
		"INSERT INTO things (id, title, type, created_at, updated_at) VALUES (?, ?, 'observation', ?, ?)",
		"thing-1", "Original", int64(1735689600000), int64(1735689600000),
	)
	require.NoError(t, err, "Exec INSERT")

	err = Exec(conn, "UPDATE things SET title = ? WHERE id = ?", "Updated", "thing-1")
	require.NoError(t, err, "Exec UPDATE")

	var title string
	err = QueryRow(conn, "SELECT title FROM things WHERE id = ?",
		func(stmt *sqlite.Stmt) error {
			title = stmt.ColumnText(0)
			return nil
		},
		"thing-1",
	)
	require.NoError(t, err, "QueryRow")
	assert.Equal(t, "Updated", title)
}

func TestExecDelete(t *testing.T) {
	_, conn := connForTest(t)

	err := Exec(conn,
		"INSERT INTO things (id, title, type, created_at, updated_at) VALUES (?, ?, 'observation', ?, ?)",
		"thing-1", "To Delete", int64(1735689600000), int64(1735689600000),
	)
	require.NoError(t, err, "Exec INSERT")

	err = Exec(conn, "DELETE FROM things WHERE id = ?", "thing-1")
	require.NoError(t, err, "Exec DELETE")

	called := false
	err = QueryRow(conn, "SELECT id FROM things WHERE id = ?",
		func(stmt *sqlite.Stmt) error {
			called = true
			return nil
		},
		"thing-1",
	)
	require.NoError(t, err, "QueryRow")
	assert.False(t, called, "thing still exists after DELETE")
}

func TestForeignKeyCascade(t *testing.T) {
	_, conn := connForTest(t)

	// Insert a thing with a property.
	err := Exec(conn,
		"INSERT INTO things (id, title, type, created_at, updated_at) VALUES (?, ?, 'observation', ?, ?)",
		"thing-1", "Parent", int64(1735689600000), int64(1735689600000),
	)
	require.NoError(t, err, "INSERT thing")

	err = Exec(conn,
		"INSERT INTO properties (thing_id, key, value) VALUES (?, ?, ?)",
		"thing-1", "type", `"task"`,
	)
	require.NoError(t, err, "INSERT property")

	// Delete the thing — property should cascade.
	err = Exec(conn, "DELETE FROM things WHERE id = ?", "thing-1")
	require.NoError(t, err, "DELETE thing")

	called := false
	err = QueryRow(conn, "SELECT key FROM properties WHERE thing_id = ?",
		func(stmt *sqlite.Stmt) error {
			called = true
			return nil
		},
		"thing-1",
	)
	require.NoError(t, err, "QueryRow")
	assert.False(t, called, "property still exists after parent thing deleted (cascade failed)")
}

func TestWithTxCommit(t *testing.T) {
	_, conn := connForTest(t)

	err := WithTx(conn, func() error {
		return Exec(conn,
			"INSERT INTO things (id, title, type, created_at, updated_at) VALUES (?, ?, 'observation', ?, ?)",
			"thing-tx", "Transactional", int64(1735689600000), int64(1735689600000),
		)
	})
	require.NoError(t, err, "WithTx")

	// Should be visible after commit.
	var title string
	err = QueryRow(conn, "SELECT title FROM things WHERE id = ?",
		func(stmt *sqlite.Stmt) error {
			title = stmt.ColumnText(0)
			return nil
		},
		"thing-tx",
	)
	require.NoError(t, err, "QueryRow")
	assert.Equal(t, "Transactional", title)
}

func TestWithTxRollback(t *testing.T) {
	_, conn := connForTest(t)

	testErr := errors.New("rollback me")
	err := WithTx(conn, func() error {
		if err := Exec(conn,
			"INSERT INTO things (id, title, type, created_at, updated_at) VALUES (?, ?, 'observation', ?, ?)",
			"thing-rb", "Should Not Exist", int64(1735689600000), int64(1735689600000),
		); err != nil {
			return err
		}
		return testErr
	})
	require.ErrorIs(t, err, testErr, "WithTx error")

	// Should not be visible after rollback.
	called := false
	err = QueryRow(conn, "SELECT id FROM things WHERE id = ?",
		func(stmt *sqlite.Stmt) error {
			called = true
			return nil
		},
		"thing-rb",
	)
	require.NoError(t, err, "QueryRow")
	assert.False(t, called, "thing exists after transaction rollback")
}

// frontierOf reads one thing's derived frontier and its reasons — the pair
// every frontier assertion needs, without the GetThing boilerplate around it.
func frontierOf(t *testing.T, conn *sqlite.Conn, id string) (Frontier, []FrontierReason) {
	t.Helper()
	got, err := GetThing(conn, id)
	require.NoErrorf(t, err, "GetThing(%s)", id)
	return got.Frontier, got.FrontierReasons
}
