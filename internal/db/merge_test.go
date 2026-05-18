package db

import (
	"context"
	"path/filepath"
	"testing"

	"zombiezen.com/go/sqlite"
	"zombiezen.com/go/sqlite/sqlitex"
)

// mergeFixture creates a {local, remote} DB pair, both freshly migrated.
type mergeFixture struct {
	t           *testing.T
	local       *DB
	remotePath  string
	localConn   *sqlite.Conn
	remoteConn  *sqlite.Conn
	remoteClose func()
}

func newMergeFixture(t *testing.T) *mergeFixture {
	t.Helper()
	dir := t.TempDir()
	localPath := filepath.Join(dir, "local.db")
	remotePath := filepath.Join(dir, "remote.db")

	local, err := Open(localPath)
	if err != nil {
		t.Fatalf("open local: %v", err)
	}
	t.Cleanup(func() { local.Close() })
	remote, err := Open(remotePath)
	if err != nil {
		t.Fatalf("open remote: %v", err)
	}

	lc, err := local.Conn(context.Background())
	if err != nil {
		t.Fatalf("local conn: %v", err)
	}
	rc, err := remote.Conn(context.Background())
	if err != nil {
		t.Fatalf("remote conn: %v", err)
	}

	closed := false
	fx := &mergeFixture{
		t:          t,
		local:      local,
		remotePath: remotePath,
		localConn:  lc,
		remoteConn: rc,
		remoteClose: func() {
			if closed {
				return
			}
			closed = true
			remote.Put(rc)
			remote.Close()
		},
	}
	t.Cleanup(func() {
		local.Put(lc)
		fx.remoteClose()
	})
	return fx
}

// mergeInsertThing writes a thing directly into the given conn (bypassing the
// public CreateThing path) so tests control timestamps and updated_by.
func mergeInsertThing(t *testing.T, conn *sqlite.Conn, id, title string, updatedAt int64, updatedBy string) {
	t.Helper()
	err := sqlitex.ExecuteTransient(conn,
		"INSERT INTO things (id, title, body, status, created_at, updated_at, updated_by) VALUES (?, ?, '', 'open', ?, ?, ?)",
		&sqlitex.ExecOptions{Args: []any{id, title, updatedAt, updatedAt, updatedBy}})
	if err != nil {
		t.Fatalf("insert thing %s: %v", id, err)
	}
}

func mergeInsertProperty(t *testing.T, conn *sqlite.Conn, thingID, key, value string, updatedAt int64, updatedBy string, deletedAt int64, deletedBy string) {
	t.Helper()
	var dat any
	var dby any
	if deletedAt > 0 {
		dat = deletedAt
		dby = deletedBy
	}
	err := sqlitex.ExecuteTransient(conn,
		"INSERT INTO properties (thing_id, key, value, updated_at, updated_by, deleted_at, deleted_by) VALUES (?, ?, ?, ?, ?, ?, ?)",
		&sqlitex.ExecOptions{Args: []any{thingID, key, value, updatedAt, updatedBy, dat, dby}})
	if err != nil {
		t.Fatalf("insert property %s.%s: %v", thingID, key, err)
	}
}

func mergeInsertEdge(t *testing.T, conn *sqlite.Conn, src, tgt, typ string, updatedAt int64, updatedBy string, deletedAt int64, deletedBy string) {
	t.Helper()
	var dat any
	var dby any
	if deletedAt > 0 {
		dat = deletedAt
		dby = deletedBy
	}
	err := sqlitex.ExecuteTransient(conn,
		"INSERT INTO edges (source_id, target_id, type, reason, created_at, created_by, updated_at, updated_by, deleted_at, deleted_by) VALUES (?, ?, ?, NULL, ?, ?, ?, ?, ?, ?)",
		&sqlitex.ExecOptions{Args: []any{src, tgt, typ, updatedAt, updatedBy, updatedAt, updatedBy, dat, dby}})
	if err != nil {
		t.Fatalf("insert edge %s-%s-%s: %v", src, tgt, typ, err)
	}
}

func mergeNow(t *testing.T, fx *mergeFixture) MergeStats {
	t.Helper()
	// Detach the remote conn so its WAL is fully flushed before we ATTACH it
	// from the local conn. Close the conn but keep the file.
	fx.remoteClose()
	stats, err := Merge(context.Background(), fx.local, fx.remotePath, "01actor-merger")
	if err != nil {
		t.Fatalf("Merge: %v", err)
	}
	return stats
}

func TestMergeEmptyLocalPopulatedRemote(t *testing.T) {
	fx := newMergeFixture(t)
	mergeInsertThing(t, fx.remoteConn, "01a", "A", 1000, "01actor-r")
	mergeInsertProperty(t, fx.remoteConn, "01a", "priority", `"high"`, 1000, "01actor-r", 0, "")

	stats := mergeNow(t, fx)
	if stats.Things.Inserted != 1 || stats.Properties.Inserted != 1 {
		t.Errorf("stats = %+v, want Things.Inserted=1, Properties.Inserted=1", stats)
	}

	var title string
	if err := QueryRow(fx.localConn, "SELECT title FROM things WHERE id = ?", func(stmt *sqlite.Stmt) error {
		title = stmt.ColumnText(0)
		return nil
	}, "01a"); err != nil || title != "A" {
		t.Errorf("local title = %q, err = %v", title, err)
	}
}

func TestMergePopulatedLocalEmptyRemote(t *testing.T) {
	fx := newMergeFixture(t)
	mergeInsertThing(t, fx.localConn, "01a", "A", 1000, "01actor-l")

	stats := mergeNow(t, fx)
	if stats.Things.Inserted != 0 || stats.Things.Updated != 0 {
		t.Errorf("stats = %+v, want all zero", stats)
	}

	var title string
	QueryRow(fx.localConn, "SELECT title FROM things WHERE id = ?", func(stmt *sqlite.Stmt) error {
		title = stmt.ColumnText(0)
		return nil
	}, "01a")
	if title != "A" {
		t.Errorf("local should be unchanged, got %q", title)
	}
}

func TestMergeRemoteNewerWins(t *testing.T) {
	fx := newMergeFixture(t)
	mergeInsertThing(t, fx.localConn, "01a", "local-A", 1000, "01actor-l")
	mergeInsertThing(t, fx.remoteConn, "01a", "remote-A", 2000, "01actor-r")

	stats := mergeNow(t, fx)
	if stats.Things.Updated != 1 || stats.Things.Unchanged != 0 {
		t.Errorf("stats = %+v, want Updated=1", stats)
	}

	var title string
	QueryRow(fx.localConn, "SELECT title FROM things WHERE id = ?", func(stmt *sqlite.Stmt) error {
		title = stmt.ColumnText(0)
		return nil
	}, "01a")
	if title != "remote-A" {
		t.Errorf("title = %q, want remote-A", title)
	}
}

func TestMergeLocalNewerWins(t *testing.T) {
	fx := newMergeFixture(t)
	mergeInsertThing(t, fx.localConn, "01a", "local-A", 2000, "01actor-l")
	mergeInsertThing(t, fx.remoteConn, "01a", "remote-A", 1000, "01actor-r")

	stats := mergeNow(t, fx)
	if stats.Things.Updated != 0 || stats.Things.Unchanged != 1 {
		t.Errorf("stats = %+v, want Unchanged=1", stats)
	}

	var title string
	QueryRow(fx.localConn, "SELECT title FROM things WHERE id = ?", func(stmt *sqlite.Stmt) error {
		title = stmt.ColumnText(0)
		return nil
	}, "01a")
	if title != "local-A" {
		t.Errorf("title = %q, want local-A", title)
	}
}

func TestMergeTieActorBreak(t *testing.T) {
	fx := newMergeFixture(t)
	// Same updated_at; remote actor lexically larger -> remote wins.
	mergeInsertThing(t, fx.localConn, "01a", "local-A", 1000, "01actor-aa")
	mergeInsertThing(t, fx.remoteConn, "01a", "remote-A", 1000, "01actor-zz")

	mergeNow(t, fx)
	var title string
	QueryRow(fx.localConn, "SELECT title FROM things WHERE id = ?", func(stmt *sqlite.Stmt) error {
		title = stmt.ColumnText(0)
		return nil
	}, "01a")
	if title != "remote-A" {
		t.Errorf("title = %q, want remote-A (lexically-larger actor wins)", title)
	}
}

func TestMergePropertyDeleteWinsOverOlderUpdate(t *testing.T) {
	fx := newMergeFixture(t)
	mergeInsertThing(t, fx.localConn, "01a", "A", 500, "01actor-l")
	mergeInsertThing(t, fx.remoteConn, "01a", "A", 500, "01actor-r")

	mergeInsertProperty(t, fx.localConn, "01a", "priority", `"high"`, 1000, "01actor-l", 0, "")
	mergeInsertProperty(t, fx.remoteConn, "01a", "priority", `"high"`, 1000, "01actor-r", 2000, "01actor-r")

	stats := mergeNow(t, fx)
	if stats.Properties.DeletedMarked != 1 {
		t.Errorf("stats = %+v, want Properties.DeletedMarked=1", stats)
	}

	var deletedAt int64
	var hasDeleted bool
	QueryRow(fx.localConn, "SELECT deleted_at FROM properties WHERE thing_id = ? AND key = ?", func(stmt *sqlite.Stmt) error {
		if stmt.ColumnType(0) == sqlite.TypeNull {
			return nil
		}
		deletedAt = stmt.ColumnInt64(0)
		hasDeleted = true
		return nil
	}, "01a", "priority")
	if !hasDeleted || deletedAt != 2000 {
		t.Errorf("deleted_at = %d (has=%v), want 2000", deletedAt, hasDeleted)
	}
}

func TestMergePropertyUpdateWinsOverOlderDelete(t *testing.T) {
	fx := newMergeFixture(t)
	mergeInsertThing(t, fx.localConn, "01a", "A", 500, "01actor-l")
	mergeInsertThing(t, fx.remoteConn, "01a", "A", 500, "01actor-r")

	// Local: tombstoned at T=1000. Remote: live update at T=2000 -> remote wins, row resurrects.
	mergeInsertProperty(t, fx.localConn, "01a", "priority", `"low"`, 500, "01actor-l", 1000, "01actor-l")
	mergeInsertProperty(t, fx.remoteConn, "01a", "priority", `"high"`, 2000, "01actor-r", 0, "")

	stats := mergeNow(t, fx)
	if stats.Properties.Updated != 1 {
		t.Errorf("stats = %+v, want Properties.Updated=1", stats)
	}

	var value string
	var deletedIsNull bool
	QueryRow(fx.localConn, "SELECT value, deleted_at IS NULL FROM properties WHERE thing_id = ? AND key = ?", func(stmt *sqlite.Stmt) error {
		value = stmt.ColumnText(0)
		deletedIsNull = stmt.ColumnInt64(1) == 1
		return nil
	}, "01a", "priority")
	if value != `"high"` || !deletedIsNull {
		t.Errorf("value=%q, deleted_at_null=%v, want value=\"high\", deleted_at NULL", value, deletedIsNull)
	}
}

func TestMergeEdgeResurrection(t *testing.T) {
	fx := newMergeFixture(t)
	mergeInsertThing(t, fx.localConn, "01a", "A", 500, "01actor-l")
	mergeInsertThing(t, fx.localConn, "01b", "B", 500, "01actor-l")
	mergeInsertThing(t, fx.remoteConn, "01a", "A", 500, "01actor-r")
	mergeInsertThing(t, fx.remoteConn, "01b", "B", 500, "01actor-r")

	// Local unlinked at T=1000; remote re-linked at T=2000 -> edge alive after merge.
	mergeInsertEdge(t, fx.localConn, "01a", "01b", "blocks", 500, "01actor-l", 1000, "01actor-l")
	mergeInsertEdge(t, fx.remoteConn, "01a", "01b", "blocks", 2000, "01actor-r", 0, "")

	mergeNow(t, fx)
	var aliveCount int
	QueryRow(fx.localConn,
		"SELECT COUNT(*) FROM edges WHERE source_id = ? AND target_id = ? AND type = ? AND deleted_at IS NULL",
		func(stmt *sqlite.Stmt) error { aliveCount = int(stmt.ColumnInt64(0)); return nil },
		"01a", "01b", "blocks")
	if aliveCount != 1 {
		t.Errorf("alive edge count = %d, want 1 (resurrection)", aliveCount)
	}
}

func TestMergeStatsCoverAllOutcomes(t *testing.T) {
	fx := newMergeFixture(t)
	// 1 inserted (only in remote): 01a
	// 1 updated (remote newer): 01b
	// 1 unchanged (local newer): 01c
	mergeInsertThing(t, fx.remoteConn, "01a", "A", 1000, "01actor-r")
	mergeInsertThing(t, fx.localConn, "01b", "old-B", 1000, "01actor-l")
	mergeInsertThing(t, fx.remoteConn, "01b", "new-B", 2000, "01actor-r")
	mergeInsertThing(t, fx.localConn, "01c", "new-C", 2000, "01actor-l")
	mergeInsertThing(t, fx.remoteConn, "01c", "old-C", 1000, "01actor-r")

	stats := mergeNow(t, fx)
	if stats.Things.Inserted != 1 || stats.Things.Updated != 1 || stats.Things.Unchanged != 1 {
		t.Errorf("Things stats = %+v, want Inserted=1 Updated=1 Unchanged=1", stats.Things)
	}
}

// Same-ms tiebreak on a property row: when (updated_at, deleted_at) are
// identical, the higher updated_by wins. Companion to TestMergeTieActorBreak
// for things; locks in the LWW tiebreak the sync-provenance fix made
// meaningful (without populated updated_by every same-ms write collapsed to
// whichever row the merge SQL happened to pick).
func TestMergePropertyTieActorBreak(t *testing.T) {
	fx := newMergeFixture(t)
	mergeInsertThing(t, fx.localConn, "01a", "A", 500, "01actor-l")
	mergeInsertThing(t, fx.remoteConn, "01a", "A", 500, "01actor-r")

	// Same updated_at, both live; remote actor lexically larger -> remote wins.
	mergeInsertProperty(t, fx.localConn, "01a", "priority", `"low"`, 1000, "01actor-aa", 0, "")
	mergeInsertProperty(t, fx.remoteConn, "01a", "priority", `"high"`, 1000, "01actor-zz", 0, "")

	mergeNow(t, fx)
	var value string
	QueryRow(fx.localConn,
		"SELECT value FROM properties WHERE thing_id = ? AND key = ?",
		func(stmt *sqlite.Stmt) error { value = stmt.ColumnText(0); return nil },
		"01a", "priority")
	if value != `"high"` {
		t.Errorf("value = %q, want \"high\" (lexically-larger actor wins)", value)
	}
}

// Same-ms tiebreak on an edge: identical (updated_at, deleted_at), differing
// updated_by; the higher updated_by wins. The companion to
// TestMergePropertyTieActorBreak / TestMergeTieActorBreak.
func TestMergeEdgeTieActorBreak(t *testing.T) {
	fx := newMergeFixture(t)
	mergeInsertThing(t, fx.localConn, "01a", "A", 500, "01actor-l")
	mergeInsertThing(t, fx.localConn, "01b", "B", 500, "01actor-l")
	mergeInsertThing(t, fx.remoteConn, "01a", "A", 500, "01actor-r")
	mergeInsertThing(t, fx.remoteConn, "01b", "B", 500, "01actor-r")

	// Local: live edge stamped by aa. Remote: tombstoned edge stamped by zz
	// at the same updated_at. Tiebreak picks zz -> edge ends up tombstoned.
	mergeInsertEdge(t, fx.localConn, "01a", "01b", "blocks", 1000, "01actor-aa", 0, "")
	mergeInsertEdge(t, fx.remoteConn, "01a", "01b", "blocks", 1000, "01actor-zz", 1000, "01actor-zz")

	mergeNow(t, fx)
	var aliveCount int
	QueryRow(fx.localConn,
		"SELECT COUNT(*) FROM edges WHERE source_id = ? AND target_id = ? AND type = ? AND deleted_at IS NULL",
		func(stmt *sqlite.Stmt) error { aliveCount = int(stmt.ColumnInt64(0)); return nil },
		"01a", "01b", "blocks")
	if aliveCount != 0 {
		t.Errorf("alive edge count = %d, want 0 (remote tombstone wins on actor tiebreak)", aliveCount)
	}
}

// Cross-table stats: one fixture exercises Inserted, Updated, DeletedMarked,
// and Unchanged on all three tables in one Merge call. Pins the contract
// emitted by `things sync` JSON output.
func TestMergeStatsAllOutcomesAllTables(t *testing.T) {
	fx := newMergeFixture(t)

	// Things: same four-outcome shape across all tables.
	mergeInsertThing(t, fx.remoteConn, "01t-ins", "remote-only", 1000, "01actor-r")
	mergeInsertThing(t, fx.localConn, "01t-upd", "local-old", 1000, "01actor-l")
	mergeInsertThing(t, fx.remoteConn, "01t-upd", "remote-new", 2000, "01actor-r")
	mergeInsertThing(t, fx.localConn, "01t-keep", "local-new", 2000, "01actor-l")
	mergeInsertThing(t, fx.remoteConn, "01t-keep", "remote-old", 1000, "01actor-r")
	// Things have no deleted_at column; the DeletedMarked outcome doesn't apply
	// at the things level (see merge.MergeStats doc).

	// Owner rows for the property and edge rows below. Identical on both
	// sides (same updated_at AND updated_by) so they don't drift into the
	// Things stats we're asserting on.
	mergeInsertThing(t, fx.localConn, "01p-owner", "owner", 500, "01actor-shared")
	mergeInsertThing(t, fx.remoteConn, "01p-owner", "owner", 500, "01actor-shared")
	mergeInsertThing(t, fx.localConn, "01p-owner2", "owner2", 500, "01actor-shared")
	mergeInsertThing(t, fx.remoteConn, "01p-owner2", "owner2", 500, "01actor-shared")

	// Properties.
	mergeInsertProperty(t, fx.remoteConn, "01p-owner", "ins-key", `"v"`, 1000, "01actor-r", 0, "")
	mergeInsertProperty(t, fx.localConn, "01p-owner", "upd-key", `"old"`, 1000, "01actor-l", 0, "")
	mergeInsertProperty(t, fx.remoteConn, "01p-owner", "upd-key", `"new"`, 2000, "01actor-r", 0, "")
	mergeInsertProperty(t, fx.localConn, "01p-owner", "keep-key", `"local"`, 2000, "01actor-l", 0, "")
	mergeInsertProperty(t, fx.remoteConn, "01p-owner", "keep-key", `"remote"`, 1000, "01actor-r", 0, "")
	mergeInsertProperty(t, fx.localConn, "01p-owner", "del-key", `"v"`, 1000, "01actor-l", 0, "")
	mergeInsertProperty(t, fx.remoteConn, "01p-owner", "del-key", `"v"`, 1000, "01actor-r", 2000, "01actor-r")

	// Edges.
	mergeInsertEdge(t, fx.remoteConn, "01p-owner", "01p-owner2", "blocks", 1000, "01actor-r", 0, "")
	mergeInsertEdge(t, fx.localConn, "01p-owner", "01p-owner2", "relates_to", 1000, "01actor-l", 0, "")
	mergeInsertEdge(t, fx.remoteConn, "01p-owner", "01p-owner2", "relates_to", 2000, "01actor-r", 0, "")
	mergeInsertEdge(t, fx.localConn, "01p-owner", "01p-owner2", "duplicate_of", 2000, "01actor-l", 0, "")
	mergeInsertEdge(t, fx.remoteConn, "01p-owner", "01p-owner2", "duplicate_of", 1000, "01actor-r", 0, "")
	mergeInsertEdge(t, fx.localConn, "01p-owner", "01p-owner2", "supersedes", 1000, "01actor-l", 0, "")
	mergeInsertEdge(t, fx.remoteConn, "01p-owner", "01p-owner2", "supersedes", 1000, "01actor-r", 2000, "01actor-r")

	stats := mergeNow(t, fx)

	// 01t-ins inserted, 01t-upd updated, 01t-keep + the two owner rows unchanged.
	// (Things has no deleted_at column, so DeletedMarked doesn't apply here.)
	if stats.Things.Inserted != 1 || stats.Things.Updated != 1 || stats.Things.Unchanged != 3 {
		t.Errorf("Things stats = %+v, want Inserted=1 Updated=1 Unchanged=3", stats.Things)
	}

	if stats.Properties.Inserted != 1 || stats.Properties.Updated != 1 ||
		stats.Properties.DeletedMarked != 1 || stats.Properties.Unchanged != 1 {
		t.Errorf("Properties stats = %+v, want each of Inserted/Updated/DeletedMarked/Unchanged = 1", stats.Properties)
	}

	if stats.Edges.Inserted != 1 || stats.Edges.Updated != 1 ||
		stats.Edges.DeletedMarked != 1 || stats.Edges.Unchanged != 1 {
		t.Errorf("Edges stats = %+v, want each of Inserted/Updated/DeletedMarked/Unchanged = 1", stats.Edges)
	}
}
