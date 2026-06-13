package db

import (
	"context"
	"errors"
	"testing"

	"zombiezen.com/go/sqlite"
)

func connForTest(t *testing.T) (*DB, *sqlite.Conn) {
	t.Helper()
	db := openTestDB(t)
	conn, err := db.Conn(context.Background())
	if err != nil {
		t.Fatalf("Conn: %v", err)
	}
	t.Cleanup(func() { db.Put(conn) })
	return db, conn
}

// createRecord builds a record row (decision or commentary) for tests. The
// public create surface, CreateThing, no longer accepts record types — they're
// captured via `things comment` (CreateComment) or arrive via the update path —
// so record-rule unit tests reach the shared worker directly. Records default
// to done (complete the moment written); a caller may still pass an explicit
// status (e.g. canceled, or an invalid one) to assert the rejection.
func createRecord(conn *sqlite.Conn, p CreateParams) (Thing, error) {
	if p.Status == "" {
		p.Status = "done"
	}
	return createThing(conn, p, true)
}

func TestExecAndQueryRow(t *testing.T) {
	_, conn := connForTest(t)

	// Insert a thing.
	err := Exec(conn,
		"INSERT INTO things (id, title, body, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
		"thing-1", "Test Thing", "A body", "observed", int64(1735689600000), int64(1735689600000),
	)
	if err != nil {
		t.Fatalf("Exec INSERT: %v", err)
	}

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
	if err != nil {
		t.Fatalf("QueryRow: %v", err)
	}
	if id != "thing-1" || title != "Test Thing" || body != "A body" || status != "observed" {
		t.Errorf("got (%q, %q, %q, %q), want (thing-1, Test Thing, A body, observed)", id, title, body, status)
	}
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
	if err != nil {
		t.Fatalf("QueryRow: %v", err)
	}
	if called {
		t.Error("scan was called for nonexistent row")
	}
}

func TestQueryMultipleRows(t *testing.T) {
	_, conn := connForTest(t)

	// Insert two things.
	for _, id := range []string{"thing-1", "thing-2"} {
		err := Exec(conn,
			"INSERT INTO things (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)",
			id, "Title "+id, int64(1735689600000), int64(1735689600000),
		)
		if err != nil {
			t.Fatalf("Exec INSERT %s: %v", id, err)
		}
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
	if err != nil {
		t.Fatalf("Query: %v", err)
	}
	if len(ids) != 2 || ids[0] != "thing-1" || ids[1] != "thing-2" {
		t.Errorf("got %v, want [thing-1, thing-2]", ids)
	}
}

func TestExecUpdate(t *testing.T) {
	_, conn := connForTest(t)

	// Insert then update.
	err := Exec(conn,
		"INSERT INTO things (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)",
		"thing-1", "Original", int64(1735689600000), int64(1735689600000),
	)
	if err != nil {
		t.Fatalf("Exec INSERT: %v", err)
	}

	err = Exec(conn, "UPDATE things SET title = ? WHERE id = ?", "Updated", "thing-1")
	if err != nil {
		t.Fatalf("Exec UPDATE: %v", err)
	}

	var title string
	err = QueryRow(conn, "SELECT title FROM things WHERE id = ?",
		func(stmt *sqlite.Stmt) error {
			title = stmt.ColumnText(0)
			return nil
		},
		"thing-1",
	)
	if err != nil {
		t.Fatalf("QueryRow: %v", err)
	}
	if title != "Updated" {
		t.Errorf("title = %q, want %q", title, "Updated")
	}
}

func TestExecDelete(t *testing.T) {
	_, conn := connForTest(t)

	err := Exec(conn,
		"INSERT INTO things (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)",
		"thing-1", "To Delete", int64(1735689600000), int64(1735689600000),
	)
	if err != nil {
		t.Fatalf("Exec INSERT: %v", err)
	}

	err = Exec(conn, "DELETE FROM things WHERE id = ?", "thing-1")
	if err != nil {
		t.Fatalf("Exec DELETE: %v", err)
	}

	called := false
	err = QueryRow(conn, "SELECT id FROM things WHERE id = ?",
		func(stmt *sqlite.Stmt) error {
			called = true
			return nil
		},
		"thing-1",
	)
	if err != nil {
		t.Fatalf("QueryRow: %v", err)
	}
	if called {
		t.Error("thing still exists after DELETE")
	}
}

func TestForeignKeyCascade(t *testing.T) {
	_, conn := connForTest(t)

	// Insert a thing with a property.
	err := Exec(conn,
		"INSERT INTO things (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)",
		"thing-1", "Parent", int64(1735689600000), int64(1735689600000),
	)
	if err != nil {
		t.Fatalf("INSERT thing: %v", err)
	}

	err = Exec(conn,
		"INSERT INTO properties (thing_id, key, value) VALUES (?, ?, ?)",
		"thing-1", "type", `"task"`,
	)
	if err != nil {
		t.Fatalf("INSERT property: %v", err)
	}

	// Delete the thing — property should cascade.
	err = Exec(conn, "DELETE FROM things WHERE id = ?", "thing-1")
	if err != nil {
		t.Fatalf("DELETE thing: %v", err)
	}

	called := false
	err = QueryRow(conn, "SELECT key FROM properties WHERE thing_id = ?",
		func(stmt *sqlite.Stmt) error {
			called = true
			return nil
		},
		"thing-1",
	)
	if err != nil {
		t.Fatalf("QueryRow: %v", err)
	}
	if called {
		t.Error("property still exists after parent thing deleted (cascade failed)")
	}
}

func TestWithTxCommit(t *testing.T) {
	_, conn := connForTest(t)

	err := WithTx(conn, func() error {
		return Exec(conn,
			"INSERT INTO things (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)",
			"thing-tx", "Transactional", int64(1735689600000), int64(1735689600000),
		)
	})
	if err != nil {
		t.Fatalf("WithTx: %v", err)
	}

	// Should be visible after commit.
	var title string
	err = QueryRow(conn, "SELECT title FROM things WHERE id = ?",
		func(stmt *sqlite.Stmt) error {
			title = stmt.ColumnText(0)
			return nil
		},
		"thing-tx",
	)
	if err != nil {
		t.Fatalf("QueryRow: %v", err)
	}
	if title != "Transactional" {
		t.Errorf("title = %q, want %q", title, "Transactional")
	}
}

func TestWithTxRollback(t *testing.T) {
	_, conn := connForTest(t)

	testErr := errors.New("rollback me")
	err := WithTx(conn, func() error {
		if err := Exec(conn,
			"INSERT INTO things (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)",
			"thing-rb", "Should Not Exist", int64(1735689600000), int64(1735689600000),
		); err != nil {
			return err
		}
		return testErr
	})
	if !errors.Is(err, testErr) {
		t.Fatalf("WithTx error = %v, want %v", err, testErr)
	}

	// Should not be visible after rollback.
	called := false
	err = QueryRow(conn, "SELECT id FROM things WHERE id = ?",
		func(stmt *sqlite.Stmt) error {
			called = true
			return nil
		},
		"thing-rb",
	)
	if err != nil {
		t.Fatalf("QueryRow: %v", err)
	}
	if called {
		t.Error("thing exists after transaction rollback")
	}
}
