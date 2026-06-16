package db

import (
	"context"
	"path/filepath"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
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
	require.NoError(t, err, "open local")
	t.Cleanup(func() { local.Close() })
	remote, err := Open(remotePath)
	require.NoError(t, err, "open remote")

	lc, err := local.Conn(context.Background())
	require.NoError(t, err, "local conn")
	rc, err := remote.Conn(context.Background())
	require.NoError(t, err, "remote conn")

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
		"INSERT INTO things (id, title, body, status, created_at, updated_at, updated_by) VALUES (?, ?, '', 'observed', ?, ?, ?)",
		&sqlitex.ExecOptions{Args: []any{id, title, updatedAt, updatedAt, updatedBy}})
	require.NoError(t, err, "insert thing %s", id)
}

// mergeInsertThingTombstoned writes a thing already carrying a deleted_at
// tombstone, the state DeleteThing produces. updatedAt is the row's last edit;
// the deletion's effective LWW timestamp is MAX(updatedAt, deletedAt).
func mergeInsertThingTombstoned(t *testing.T, conn *sqlite.Conn, id, title string, updatedAt int64, updatedBy string, deletedAt int64, deletedBy string) {
	t.Helper()
	err := sqlitex.ExecuteTransient(conn,
		"INSERT INTO things (id, title, body, status, created_at, updated_at, updated_by, deleted_at, deleted_by) VALUES (?, ?, '', 'observed', ?, ?, ?, ?, ?)",
		&sqlitex.ExecOptions{Args: []any{id, title, updatedAt, updatedAt, updatedBy, deletedAt, deletedBy}})
	require.NoError(t, err, "insert tombstoned thing %s", id)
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
	require.NoError(t, err, "insert property %s.%s", thingID, key)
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
	require.NoError(t, err, "insert edge %s-%s-%s", src, tgt, typ)
}

// mergeInsertComment writes a comment row directly. Timestamps land in the
// comments TEXT columns as epoch-ms (binding int64 stores the text form);
// deletedAt==0 leaves the tombstone NULL.
func mergeInsertComment(t *testing.T, conn *sqlite.Conn, id, thingID, body string, updatedAt int64, updatedBy string, deletedAt int64) {
	t.Helper()
	var dat any
	if deletedAt > 0 {
		dat = deletedAt
	}
	// thing_id carries a FK to things(id); seed the home thing so the comment can
	// reference it. INSERT OR IGNORE keeps both sides' seed identical and idempotent
	// across the local/remote calls, so it never perturbs the things merge stats.
	if thingID != "" {
		require.NoError(t, sqlitex.ExecuteTransient(conn,
			"INSERT OR IGNORE INTO things (id, title, body, status, type, created_at, updated_at, updated_by) VALUES (?, '', '', 'planned', 'work', 1, 1, '01actor')",
			&sqlitex.ExecOptions{Args: []any{thingID}}))
	}
	err := sqlitex.ExecuteTransient(conn,
		"INSERT INTO comments (id, thing_id, title, body, scope, created_at, created_by, session, updated_at, updated_by, deleted_at) VALUES (?, ?, '', ?, '[]', ?, '01actor', '', ?, ?, ?)",
		&sqlitex.ExecOptions{Args: []any{id, thingID, body, updatedAt, updatedAt, updatedBy, dat}})
	require.NoError(t, err, "insert comment %s", id)
}

func mergeNow(t *testing.T, fx *mergeFixture) SyncStats {
	t.Helper()
	// Detach the remote conn so its WAL is fully flushed before we ATTACH it
	// from the local conn. Close the conn but keep the file.
	fx.remoteClose()
	stats, err := Merge(context.Background(), fx.local, fx.remotePath, "01actor-merger")
	require.NoError(t, err, "Merge")
	return stats
}

// pushStatsNow runs PushStats against the fixture, treating fx.local as main
// (what would be pushed) and fx.remotePath as the parent snapshot.
func pushStatsNow(t *testing.T, fx *mergeFixture) SyncStats {
	t.Helper()
	fx.remoteClose()
	stats, err := PushStats(context.Background(), fx.local, fx.remotePath)
	require.NoError(t, err, "PushStats")
	return stats
}

func TestMergeEmptyLocalPopulatedRemote(t *testing.T) {
	fx := newMergeFixture(t)
	mergeInsertThing(t, fx.remoteConn, "01a", "A", 1000, "01actor-r")
	mergeInsertProperty(t, fx.remoteConn, "01a", "priority", `"high"`, 1000, "01actor-r", 0, "")

	stats := mergeNow(t, fx)
	assert.Equal(t, 1, stats.Things.Added, "Things.Added")
	assert.Equal(t, 1, stats.Properties.Added, "Properties.Added")

	var title string
	err := QueryRow(fx.localConn, "SELECT title FROM things WHERE id = ?", func(stmt *sqlite.Stmt) error {
		title = stmt.ColumnText(0)
		return nil
	}, "01a")
	require.NoError(t, err)
	assert.Equal(t, "A", title, "local title")
}

func TestMergePopulatedLocalEmptyRemote(t *testing.T) {
	fx := newMergeFixture(t)
	mergeInsertThing(t, fx.localConn, "01a", "A", 1000, "01actor-l")

	stats := mergeNow(t, fx)
	assert.Equal(t, 0, stats.Things.Added, "Things.Added")
	assert.Equal(t, 0, stats.Things.Updated, "Things.Updated")

	var title string
	QueryRow(fx.localConn, "SELECT title FROM things WHERE id = ?", func(stmt *sqlite.Stmt) error {
		title = stmt.ColumnText(0)
		return nil
	}, "01a")
	assert.Equal(t, "A", title, "local should be unchanged")
}

func TestMergeRemoteNewerWins(t *testing.T) {
	fx := newMergeFixture(t)
	mergeInsertThing(t, fx.localConn, "01a", "local-A", 1000, "01actor-l")
	mergeInsertThing(t, fx.remoteConn, "01a", "remote-A", 2000, "01actor-r")

	stats := mergeNow(t, fx)
	assert.Equal(t, 1, stats.Things.Updated, "Things.Updated")
	assert.Equal(t, 0, stats.Things.Unchanged, "Things.Unchanged")

	var title string
	QueryRow(fx.localConn, "SELECT title FROM things WHERE id = ?", func(stmt *sqlite.Stmt) error {
		title = stmt.ColumnText(0)
		return nil
	}, "01a")
	assert.Equal(t, "remote-A", title)
}

func TestMergeLocalNewerWins(t *testing.T) {
	fx := newMergeFixture(t)
	mergeInsertThing(t, fx.localConn, "01a", "local-A", 2000, "01actor-l")
	mergeInsertThing(t, fx.remoteConn, "01a", "remote-A", 1000, "01actor-r")

	stats := mergeNow(t, fx)
	assert.Equal(t, 0, stats.Things.Updated, "Things.Updated")
	assert.Equal(t, 1, stats.Things.Unchanged, "Things.Unchanged")

	var title string
	QueryRow(fx.localConn, "SELECT title FROM things WHERE id = ?", func(stmt *sqlite.Stmt) error {
		title = stmt.ColumnText(0)
		return nil
	}, "01a")
	assert.Equal(t, "local-A", title)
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
	assert.Equal(t, "remote-A", title, "lexically-larger actor wins")
}

func TestMergePropertyDeleteWinsOverOlderUpdate(t *testing.T) {
	fx := newMergeFixture(t)
	mergeInsertThing(t, fx.localConn, "01a", "A", 500, "01actor-l")
	mergeInsertThing(t, fx.remoteConn, "01a", "A", 500, "01actor-r")

	mergeInsertProperty(t, fx.localConn, "01a", "priority", `"high"`, 1000, "01actor-l", 0, "")
	mergeInsertProperty(t, fx.remoteConn, "01a", "priority", `"high"`, 1000, "01actor-r", 2000, "01actor-r")

	stats := mergeNow(t, fx)
	assert.Equal(t, 1, stats.Properties.Removed, "Properties.Removed")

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
	assert.True(t, hasDeleted, "deleted_at should be set")
	assert.Equal(t, int64(2000), deletedAt, "deleted_at")
}

func TestMergePropertyUpdateWinsOverOlderDelete(t *testing.T) {
	fx := newMergeFixture(t)
	mergeInsertThing(t, fx.localConn, "01a", "A", 500, "01actor-l")
	mergeInsertThing(t, fx.remoteConn, "01a", "A", 500, "01actor-r")

	// Local: tombstoned at T=1000. Remote: live update at T=2000 -> remote wins, row resurrects.
	mergeInsertProperty(t, fx.localConn, "01a", "priority", `"low"`, 500, "01actor-l", 1000, "01actor-l")
	mergeInsertProperty(t, fx.remoteConn, "01a", "priority", `"high"`, 2000, "01actor-r", 0, "")

	stats := mergeNow(t, fx)
	assert.Equal(t, 1, stats.Properties.Updated, "Properties.Updated")

	var value string
	var deletedIsNull bool
	QueryRow(fx.localConn, "SELECT value, deleted_at IS NULL FROM properties WHERE thing_id = ? AND key = ?", func(stmt *sqlite.Stmt) error {
		value = stmt.ColumnText(0)
		deletedIsNull = stmt.ColumnInt64(1) == 1
		return nil
	}, "01a", "priority")
	assert.Equal(t, `"high"`, value)
	assert.True(t, deletedIsNull, "deleted_at should be NULL")
}

func TestMergeThingDeleteWinsOverOlderUpdate(t *testing.T) {
	fx := newMergeFixture(t)
	// Local holds the thing live; remote tombstoned it later -> remote wins.
	mergeInsertThing(t, fx.localConn, "01a", "A", 500, "01actor-l")
	mergeInsertThingTombstoned(t, fx.remoteConn, "01a", "A", 500, "01actor-r", 2000, "01actor-r")

	stats := mergeNow(t, fx)
	assert.Equal(t, 1, stats.Things.Removed, "Things.Removed")

	var deletedAt int64
	var hasDeleted bool
	QueryRow(fx.localConn, "SELECT deleted_at FROM things WHERE id = ?", func(stmt *sqlite.Stmt) error {
		if stmt.ColumnType(0) == sqlite.TypeNull {
			return nil
		}
		deletedAt = stmt.ColumnInt64(0)
		hasDeleted = true
		return nil
	}, "01a")
	assert.True(t, hasDeleted, "local live thing should be tombstoned")
	assert.Equal(t, int64(2000), deletedAt, "deleted_at")
}

// The resurrection this whole feature exists to prevent: a peer weeks behind
// still holds the thing live, but its older timestamp must not undo the delete.
func TestMergeThingDeleteNotResurrectedByOlderLiveRemote(t *testing.T) {
	fx := newMergeFixture(t)
	// Local: deleted at T=2000. Remote: stale live copy at T=500 -> local wins.
	mergeInsertThingTombstoned(t, fx.localConn, "01a", "A", 2000, "01actor-l", 2000, "01actor-l")
	mergeInsertThing(t, fx.remoteConn, "01a", "A", 500, "01actor-r")

	stats := mergeNow(t, fx)
	assert.Equal(t, 0, stats.Things.Removed, "Things.Removed")
	assert.Equal(t, 0, stats.Things.Updated, "Things.Updated")

	var deletedIsNull bool
	QueryRow(fx.localConn, "SELECT deleted_at IS NULL FROM things WHERE id = ?", func(stmt *sqlite.Stmt) error {
		deletedIsNull = stmt.ColumnInt64(0) == 1
		return nil
	}, "01a")
	assert.False(t, deletedIsNull, "stale live remote must not resurrect the deleted thing")
}

// A fresh comment on the remote merges in as its own LWW table row, homed on
// its thing_id — the round-trip that keeps comments replicating now that they
// no longer ride the things table.
func TestMergeCommentInsertsFromRemote(t *testing.T) {
	fx := newMergeFixture(t)
	mergeInsertComment(t, fx.remoteConn, "01c", "01a", "a note", 1000, "01actor-r", 0)

	stats := mergeNow(t, fx)
	assert.Equal(t, 1, stats.Comments.Added, "remote comment is inserted")

	got, err := GetOwnComments(fx.localConn, "01a")
	require.NoError(t, err)
	require.Len(t, got, 1)
	assert.Equal(t, "01c", got[0].ID)
	assert.Equal(t, "a note", got[0].Body)
	assert.Equal(t, "01a", got[0].ThingID)
}

// The LWW proof: a retraction (deleted_at set later than the local live row's
// updated_at) wins on merge, so the tombstone propagates and the comment stops
// surfacing on the other side.
// TestMergeCommentTombstoneWins and TestMergeCommentUpdateWinsOverOlderTombstone
// exercise the retract/edit LWW semantics the comments table is BUILT TOWARD —
// the edit/retract command surface is deferred and not yet wired, so no live
// code path sets a comment's deleted_at or bumps updated_at today. These tests
// pin the merge behavior so it stays correct for when that surface lands; they
// insert the tombstone/update directly rather than through a (nonexistent) API.
func TestMergeCommentTombstoneWins(t *testing.T) {
	fx := newMergeFixture(t)
	// Both sides hold the live comment; the remote then retracts it at T=2000.
	mergeInsertComment(t, fx.localConn, "01c", "01a", "a note", 1000, "01actor-l", 0)
	mergeInsertComment(t, fx.remoteConn, "01c", "01a", "a note", 1000, "01actor-r", 2000)

	stats := mergeNow(t, fx)
	assert.Equal(t, 1, stats.Comments.Removed, "remote tombstone wins")

	// The tombstone landed locally, so the comment no longer surfaces.
	got, err := GetOwnComments(fx.localConn, "01a")
	require.NoError(t, err)
	assert.Empty(t, got, "a retracted comment does not surface")

	var deletedAt int64
	require.NoError(t, QueryRow(fx.localConn,
		"SELECT deleted_at FROM comments WHERE id = ?",
		func(stmt *sqlite.Stmt) error { deletedAt = stmt.ColumnInt64(0); return nil }, "01c"))
	assert.Equal(t, int64(2000), deletedAt, "the retraction timestamp propagated")
}

// The inverse: a local live update newer than a remote tombstone wins, so the
// comment resurrects rather than staying retracted.
func TestMergeCommentUpdateWinsOverOlderTombstone(t *testing.T) {
	fx := newMergeFixture(t)
	mergeInsertComment(t, fx.localConn, "01c", "01a", "live again", 3000, "01actor-l", 0)
	mergeInsertComment(t, fx.remoteConn, "01c", "01a", "stale", 1000, "01actor-r", 2000)

	stats := mergeNow(t, fx)
	assert.Equal(t, 1, stats.Comments.Unchanged, "older remote tombstone loses, local untouched")

	got, err := GetOwnComments(fx.localConn, "01a")
	require.NoError(t, err)
	require.Len(t, got, 1)
	assert.Equal(t, "live again", got[0].Body)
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
	assert.Equal(t, 1, aliveCount, "alive edge count (resurrection)")
}

func TestSyncStatsCoverAllOutcomes(t *testing.T) {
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
	assert.Equal(t, 1, stats.Things.Added, "Things.Added")
	assert.Equal(t, 1, stats.Things.Updated, "Things.Updated")
	assert.Equal(t, 1, stats.Things.Unchanged, "Things.Unchanged")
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
	assert.Equal(t, `"high"`, value, "lexically-larger actor wins")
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
	assert.Equal(t, 0, aliveCount, "remote tombstone wins on actor tiebreak")
}

// Cross-table stats: one fixture exercises added, updated, removed,
// and Unchanged on all three tables in one Merge call. Pins the contract
// emitted by `things sync` JSON output.
func TestSyncStatsAllOutcomesAllTables(t *testing.T) {
	fx := newMergeFixture(t)

	// Things: same four-outcome shape across all tables.
	mergeInsertThing(t, fx.remoteConn, "01t-ins", "remote-only", 1000, "01actor-r")
	mergeInsertThing(t, fx.localConn, "01t-upd", "local-old", 1000, "01actor-l")
	mergeInsertThing(t, fx.remoteConn, "01t-upd", "remote-new", 2000, "01actor-r")
	mergeInsertThing(t, fx.localConn, "01t-keep", "local-new", 2000, "01actor-l")
	mergeInsertThing(t, fx.remoteConn, "01t-keep", "remote-old", 1000, "01actor-r")
	// Things now carry a tombstone, so removed applies here too: local live,
	// remote tombstoned later -> the merge classifies it removed.
	mergeInsertThing(t, fx.localConn, "01t-del", "local-live", 1000, "01actor-l")
	mergeInsertThingTombstoned(t, fx.remoteConn, "01t-del", "remote-del", 2000, "01actor-r", 2000, "01actor-r")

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

	// 01t-ins inserted, 01t-upd updated, 01t-del removed, 01t-keep + the two
	// owner rows unchanged.
	assert.Equal(t, 1, stats.Things.Added, "Things.Added")
	assert.Equal(t, 1, stats.Things.Updated, "Things.Updated")
	assert.Equal(t, 1, stats.Things.Removed, "Things.Removed")
	assert.Equal(t, 3, stats.Things.Unchanged, "Things.Unchanged")

	assert.Equal(t, 1, stats.Properties.Added, "Properties.Added")
	assert.Equal(t, 1, stats.Properties.Updated, "Properties.Updated")
	assert.Equal(t, 1, stats.Properties.Removed, "Properties.Removed")
	assert.Equal(t, 1, stats.Properties.Unchanged, "Properties.Unchanged")

	assert.Equal(t, 1, stats.Edges.Added, "Edges.Added")
	assert.Equal(t, 1, stats.Edges.Updated, "Edges.Updated")
	assert.Equal(t, 1, stats.Edges.Removed, "Edges.Removed")
	assert.Equal(t, 1, stats.Edges.Unchanged, "Edges.Unchanged")
}

func mergeInsertChange(t *testing.T, conn *sqlite.Conn, id, thingID string, createdAt int64, op string) {
	t.Helper()
	err := sqlitex.ExecuteTransient(conn,
		"INSERT INTO changes (id, subject_kind, thing_id, actor, op, diff, message, context, created_at) VALUES (?, 'thing', ?, 'actor', ?, '{}', '', '{}', ?)",
		&sqlitex.ExecOptions{Args: []any{id, thingID, op, createdAt}})
	require.NoError(t, err, "insert change %s", id)
}

// Changes merge by ID: insert-if-missing, immutable. A row that exists on
// both sides counts as unchanged; only the remote-only row is added.
func TestMergeChangesAppendOnly(t *testing.T) {
	fx := newMergeFixture(t)
	mergeInsertThing(t, fx.localConn, "01a", "A", 500, "01actor-l")
	mergeInsertThing(t, fx.remoteConn, "01a", "A", 500, "01actor-r")

	// Shared change row — must not be duplicated by merge.
	mergeInsertChange(t, fx.localConn, "01chg-shared", "01a", 1000, "create")
	mergeInsertChange(t, fx.remoteConn, "01chg-shared", "01a", 1000, "create")
	// Remote-only.
	mergeInsertChange(t, fx.remoteConn, "01chg-remote", "01a", 2000, "update")
	// Local-only — survives untouched.
	mergeInsertChange(t, fx.localConn, "01chg-local", "01a", 1500, "update")

	stats := mergeNow(t, fx)
	assert.Equal(t, 1, stats.Changes.Added, "Changes.Added")
	assert.Equal(t, 1, stats.Changes.Unchanged, "Changes.Unchanged")

	var total int
	require.NoError(t, QueryRow(fx.localConn, "SELECT COUNT(*) FROM changes", func(stmt *sqlite.Stmt) error {
		total = int(stmt.ColumnInt64(0))
		return nil
	}))
	assert.Equal(t, 3, total, "local changes total = local+remote+shared")

	// Ordering is part of the contract: ticket criterion 1 says machine B
	// holds the same changes rows in the same order as machine A.
	var ids []string
	require.NoError(t, Query(fx.localConn, "SELECT id FROM changes ORDER BY created_at, id", func(stmt *sqlite.Stmt) error {
		ids = append(ids, stmt.ColumnText(0))
		return nil
	}))
	assert.Equal(t, []string{"01chg-shared", "01chg-local", "01chg-remote"}, ids,
		"changes should sort by (created_at, id) regardless of which side inserted them")
}

// A deleted thing's log must not resurrect from a lagging peer. Local has the
// thing tombstoned (and, like DeleteThing, no change rows left for it); the peer
// still holds it live and carries its change rows. After merge the delete wins
// and the peer's change rows are purged, not inserted — so `things log` stays
// empty for the deleted thing across the cluster.
func TestMergePurgesChangesForTombstonedThing(t *testing.T) {
	fx := newMergeFixture(t)
	mergeInsertThingTombstoned(t, fx.localConn, "01a", "deleted-local", 2000, "01actor-l", 2000, "01actor-l")
	mergeInsertThing(t, fx.remoteConn, "01a", "still-live-remote", 1000, "01actor-r")
	mergeInsertChange(t, fx.remoteConn, "01chg-r", "01a", 1500, "update")

	mergeNow(t, fx)

	assert.True(t, tombstoned(t, fx.localConn, "SELECT deleted_at FROM things WHERE id = ?", "01a"),
		"the local delete wins")
	var count int
	require.NoError(t, QueryRow(fx.localConn, "SELECT COUNT(*) FROM changes WHERE thing_id = ?", func(stmt *sqlite.Stmt) error {
		count = int(stmt.ColumnInt64(0))
		return nil
	}, "01a"))
	assert.Zero(t, count, "the peer's change rows for the deleted thing are purged, not resurrected")
}

// The purge also covers edge-subject change rows: an edge with a tombstoned
// endpoint is gone, so its change rows must not survive (or resurrect) even
// though the edge's other endpoint is still live. Without the edge_source_id /
// edge_target_id clauses a lagging peer's link rows would persist for a deleted
// thing's edges.
func TestMergePurgesEdgeChangesForTombstonedEndpoint(t *testing.T) {
	fx := newMergeFixture(t)
	// Local: 01a deleted, 01b still live.
	mergeInsertThingTombstoned(t, fx.localConn, "01a", "deleted-local", 2000, "01actor-l", 2000, "01actor-l")
	mergeInsertThing(t, fx.localConn, "01b", "survivor", 500, "01actor-l")
	// Remote (lagging): both live, and an edge change row between them.
	mergeInsertThing(t, fx.remoteConn, "01a", "still-live", 1000, "01actor-r")
	mergeInsertThing(t, fx.remoteConn, "01b", "survivor", 500, "01actor-r")
	require.NoError(t, sqlitex.ExecuteTransient(fx.remoteConn,
		`INSERT INTO changes (id, subject_kind, edge_source_id, edge_target_id, edge_type, actor, op, diff, message, context, created_at)
		 VALUES ('01chg-edge', 'edge', '01a', '01b', 'child_of', 'actor', 'link', '{}', '', '{}', 1500)`,
		nil))

	mergeNow(t, fx)

	var count int
	require.NoError(t, QueryRow(fx.localConn,
		"SELECT COUNT(*) FROM changes WHERE edge_source_id = ? OR edge_target_id = ?",
		func(stmt *sqlite.Stmt) error {
			count = int(stmt.ColumnInt64(0))
			return nil
		}, "01a", "01a"))
	assert.Zero(t, count, "edge change rows touching the tombstoned endpoint are purged, not resurrected")
}

// Edge-subject change row round-trips through merge: the CHECK constraint
// requires the edge identity columns and forbids thing_id. Locks in that
// the merge insert keeps that shape intact.
func TestMergeChangesEdgeSubject(t *testing.T) {
	fx := newMergeFixture(t)
	mergeInsertThing(t, fx.localConn, "01a", "A", 500, "01actor-l")
	mergeInsertThing(t, fx.localConn, "01b", "B", 500, "01actor-l")
	mergeInsertThing(t, fx.remoteConn, "01a", "A", 500, "01actor-r")
	mergeInsertThing(t, fx.remoteConn, "01b", "B", 500, "01actor-r")
	err := sqlitex.ExecuteTransient(fx.remoteConn,
		`INSERT INTO changes (id, subject_kind, edge_source_id, edge_target_id, edge_type, actor, op, diff, message, context, created_at)
		 VALUES ('01chg-edge', 'edge', '01a', '01b', 'addresses', 'actor', 'link', '{}', 'because reasons', '{}', 1000)`, nil)
	require.NoError(t, err)

	mergeNow(t, fx)

	var src, tgt, typ, msg string
	require.NoError(t, QueryRow(fx.localConn,
		"SELECT edge_source_id, edge_target_id, edge_type, message FROM changes WHERE id = ?",
		func(stmt *sqlite.Stmt) error {
			src = stmt.ColumnText(0)
			tgt = stmt.ColumnText(1)
			typ = stmt.ColumnText(2)
			msg = stmt.ColumnText(3)
			return nil
		}, "01chg-edge"))
	assert.Equal(t, "01a", src)
	assert.Equal(t, "01b", tgt)
	assert.Equal(t, "addresses", typ)
	assert.Equal(t, "because reasons", msg)
}

// Re-merging the same remote is a no-op for changes — added goes to 0,
// Unchanged to the full count. Locks in append-only idempotency.
func TestMergeChangesIdempotent(t *testing.T) {
	fx := newMergeFixture(t)
	mergeInsertThing(t, fx.localConn, "01a", "A", 500, "01actor-l")
	mergeInsertThing(t, fx.remoteConn, "01a", "A", 500, "01actor-r")
	mergeInsertChange(t, fx.remoteConn, "01chg-1", "01a", 1000, "create")
	mergeInsertChange(t, fx.remoteConn, "01chg-2", "01a", 2000, "update")

	stats := mergeNow(t, fx)
	require.Equal(t, 2, stats.Changes.Added, "first merge inserts both")

	stats2, err := Merge(context.Background(), fx.local, fx.remotePath, "01actor-merger")
	require.NoError(t, err)
	assert.Equal(t, 0, stats2.Changes.Added, "second merge inserts nothing")
	assert.Equal(t, 2, stats2.Changes.Unchanged, "second merge marks both unchanged")
}

func mergeInsertFacet(t *testing.T, conn *sqlite.Conn, key string, updatedAt int64, updatedBy string, deletedAt int64, deletedBy string) {
	t.Helper()
	var dat, dby any
	if deletedAt > 0 {
		dat = deletedAt
		dby = deletedBy
	}
	err := sqlitex.ExecuteTransient(conn,
		`INSERT INTO facets (key, multi_value, auto_populate, created_at, updated_at, updated_by, deleted_at, deleted_by)
		 VALUES (?, 0, NULL, ?, ?, ?, ?, ?)
		 ON CONFLICT(key) DO UPDATE SET
		   updated_at = excluded.updated_at,
		   updated_by = excluded.updated_by,
		   deleted_at = excluded.deleted_at,
		   deleted_by = excluded.deleted_by`,
		&sqlitex.ExecOptions{Args: []any{key, updatedAt, updatedAt, updatedBy, dat, dby}})
	require.NoError(t, err, "insert facet %s", key)
}

// Facets merge LWW on key. Remote's later undeclare wins over local's earlier
// declare.
func TestMergeFacetsLWWTombstoneWins(t *testing.T) {
	fx := newMergeFixture(t)
	mergeInsertFacet(t, fx.localConn, "area", 1000, "01actor-l", 0, "")
	mergeInsertFacet(t, fx.remoteConn, "area", 2000, "01actor-r", 2000, "01actor-r")

	stats := mergeNow(t, fx)
	assert.Equal(t, 1, stats.Facets.Removed, "Facets.Removed")

	var deletedNotNull bool
	require.NoError(t, QueryRow(fx.localConn, "SELECT deleted_at IS NOT NULL FROM facets WHERE key = ?", func(stmt *sqlite.Stmt) error {
		deletedNotNull = stmt.ColumnInt64(0) == 1
		return nil
	}, "area"))
	assert.True(t, deletedNotNull, "facet 'area' should be tombstoned after merge")
}

// multi_value travels through the merge upsert correctly. Without this test
// the `excluded.multi_value` clause is uncovered.
func TestMergeFacetsMultiValueRoundTrip(t *testing.T) {
	fx := newMergeFixture(t)
	err := sqlitex.ExecuteTransient(fx.remoteConn,
		`INSERT INTO facets (key, multi_value, auto_populate, created_at, updated_at, updated_by) VALUES ('tags', 1, 'provenance', 0, 1000, '01actor-r')`, nil)
	require.NoError(t, err)

	stats := mergeNow(t, fx)
	assert.Equal(t, 1, stats.Facets.Added)

	var multi int
	var auto string
	require.NoError(t, QueryRow(fx.localConn,
		"SELECT multi_value, auto_populate FROM facets WHERE key = ?",
		func(stmt *sqlite.Stmt) error {
			multi = int(stmt.ColumnInt64(0))
			auto = stmt.ColumnText(1)
			return nil
		}, "tags"))
	assert.Equal(t, 1, multi, "multi_value should round-trip true")
	assert.Equal(t, "provenance", auto, "auto_populate should round-trip")
}

// Same-ms tiebreak: actor lex-larger wins, same as other tables.
func TestMergeFacetsTieActorBreak(t *testing.T) {
	fx := newMergeFixture(t)
	mergeInsertFacet(t, fx.localConn, "newfacet", 1000, "01actor-aa", 0, "")
	mergeInsertFacet(t, fx.remoteConn, "newfacet", 1000, "01actor-zz", 1000, "01actor-zz")

	mergeNow(t, fx)
	var deletedNotNull bool
	require.NoError(t, QueryRow(fx.localConn, "SELECT deleted_at IS NOT NULL FROM facets WHERE key = ?", func(stmt *sqlite.Stmt) error {
		deletedNotNull = stmt.ColumnInt64(0) == 1
		return nil
	}, "newfacet"))
	assert.True(t, deletedNotNull, "remote tombstone should win on actor tiebreak")
}

// State (things) and changes merge independently: an LWW conflict on a thing
// does not affect changes-table merge, and vice versa.
func TestMergeChangesAndThingsIndependent(t *testing.T) {
	fx := newMergeFixture(t)
	mergeInsertThing(t, fx.localConn, "01a", "local-A", 2000, "01actor-l")
	mergeInsertThing(t, fx.remoteConn, "01a", "remote-A", 1000, "01actor-r")
	mergeInsertChange(t, fx.remoteConn, "01chg-1", "01a", 5000, "update")

	stats := mergeNow(t, fx)
	assert.Equal(t, 1, stats.Things.Unchanged, "local thing newer; LWW keeps local")
	assert.Equal(t, 1, stats.Changes.Added, "change row inserts despite thing LWW")
}

// addresses edges sync with the same LWW path as any other edge type.
func TestMergeAddressesEdgeRoundTrip(t *testing.T) {
	fx := newMergeFixture(t)
	mergeInsertThing(t, fx.localConn, "01a", "A", 500, "01actor-l")
	mergeInsertThing(t, fx.localConn, "01b", "B", 500, "01actor-l")
	mergeInsertThing(t, fx.remoteConn, "01a", "A", 500, "01actor-r")
	mergeInsertThing(t, fx.remoteConn, "01b", "B", 500, "01actor-r")
	mergeInsertEdge(t, fx.remoteConn, "01a", "01b", "addresses", 1000, "01actor-r", 0, "")

	stats := mergeNow(t, fx)
	assert.Equal(t, 1, stats.Edges.Added)

	var typ string
	require.NoError(t, QueryRow(fx.localConn,
		"SELECT type FROM edges WHERE source_id = ? AND target_id = ? AND type = ?",
		func(stmt *sqlite.Stmt) error { typ = stmt.ColumnText(0); return nil },
		"01a", "01b", "addresses"))
	assert.Equal(t, "addresses", typ, "addresses edge should be present locally")
}

// TestMergeCarriesOutcomeConditions confirms the new outcome/conditions columns
// ride along under the same full-row LWW as the rest of the thing.
func TestMergeCarriesOutcomeConditions(t *testing.T) {
	fx := newMergeFixture(t)
	err := sqlitex.ExecuteTransient(fx.remoteConn,
		"INSERT INTO things (id, title, body, status, type, created_at, updated_at, updated_by, outcome, conditions) VALUES (?, 'A', '', 'planned', 'task', 1000, 1000, '01actor-r', ?, ?)",
		&sqlitex.ExecOptions{Args: []any{"01a", "tests pass", "no regressions"}})
	require.NoError(t, err)

	stats := mergeNow(t, fx)
	assert.Equal(t, 1, stats.Things.Added)

	var outcome, conditions string
	require.NoError(t, QueryRow(fx.localConn,
		"SELECT outcome, conditions FROM things WHERE id = ?",
		func(stmt *sqlite.Stmt) error {
			outcome = stmt.ColumnText(0)
			conditions = stmt.ColumnText(1)
			return nil
		}, "01a"))
	assert.Equal(t, "tests pass", outcome)
	assert.Equal(t, "no regressions", conditions)
}

// TestPushStatsAllOutcomesAllTables mirrors TestSyncStatsAllOutcomesAllTables
// for PushStats: same four outcome cells per table, but counting from main
// (= what's about to be pushed) against the parent snapshot. fx.local plays
// "main"; fx.remote plays "parent".
func TestPushStatsAllOutcomesAllTables(t *testing.T) {
	fx := newMergeFixture(t)

	// Things.
	// inserted: in main only.
	mergeInsertThing(t, fx.localConn, "01t-ins", "main-only", 1000, "01actor-l")
	// updated: in both, main newer.
	mergeInsertThing(t, fx.localConn, "01t-upd", "main-new", 2000, "01actor-l")
	mergeInsertThing(t, fx.remoteConn, "01t-upd", "parent-old", 1000, "01actor-r")
	// unchanged: in both, parent newer (main lost the LWW race; nothing to report).
	mergeInsertThing(t, fx.localConn, "01t-keep", "main-old", 1000, "01actor-l")
	mergeInsertThing(t, fx.remoteConn, "01t-keep", "parent-new", 2000, "01actor-r")

	// Owner rows for the property/edge cases below. Identical on both sides so
	// they classify as unchanged and don't drift into the per-table assertions.
	mergeInsertThing(t, fx.localConn, "01p-owner", "owner", 500, "01actor-shared")
	mergeInsertThing(t, fx.remoteConn, "01p-owner", "owner", 500, "01actor-shared")
	mergeInsertThing(t, fx.localConn, "01p-owner2", "owner2", 500, "01actor-shared")
	mergeInsertThing(t, fx.remoteConn, "01p-owner2", "owner2", 500, "01actor-shared")

	// Properties.
	mergeInsertProperty(t, fx.localConn, "01p-owner", "ins-key", `"v"`, 1000, "01actor-l", 0, "")
	mergeInsertProperty(t, fx.localConn, "01p-owner", "upd-key", `"new"`, 2000, "01actor-l", 0, "")
	mergeInsertProperty(t, fx.remoteConn, "01p-owner", "upd-key", `"old"`, 1000, "01actor-r", 0, "")
	mergeInsertProperty(t, fx.localConn, "01p-owner", "keep-key", `"main-old"`, 1000, "01actor-l", 0, "")
	mergeInsertProperty(t, fx.remoteConn, "01p-owner", "keep-key", `"parent-new"`, 2000, "01actor-r", 0, "")
	mergeInsertProperty(t, fx.localConn, "01p-owner", "del-key", `"v"`, 1000, "01actor-l", 2000, "01actor-l")
	mergeInsertProperty(t, fx.remoteConn, "01p-owner", "del-key", `"v"`, 1000, "01actor-r", 0, "")

	// Edges.
	mergeInsertEdge(t, fx.localConn, "01p-owner", "01p-owner2", "blocks", 1000, "01actor-l", 0, "")
	mergeInsertEdge(t, fx.localConn, "01p-owner", "01p-owner2", "relates_to", 2000, "01actor-l", 0, "")
	mergeInsertEdge(t, fx.remoteConn, "01p-owner", "01p-owner2", "relates_to", 1000, "01actor-r", 0, "")
	mergeInsertEdge(t, fx.localConn, "01p-owner", "01p-owner2", "duplicate_of", 1000, "01actor-l", 0, "")
	mergeInsertEdge(t, fx.remoteConn, "01p-owner", "01p-owner2", "duplicate_of", 2000, "01actor-r", 0, "")
	mergeInsertEdge(t, fx.localConn, "01p-owner", "01p-owner2", "supersedes", 1000, "01actor-l", 2000, "01actor-l")
	mergeInsertEdge(t, fx.remoteConn, "01p-owner", "01p-owner2", "supersedes", 1000, "01actor-r", 0, "")

	stats := pushStatsNow(t, fx)

	// 01t-ins inserted, 01t-upd updated, 01t-keep + the two owner rows unchanged.
	assert.Equal(t, 1, stats.Things.Added, "Things.Added")
	assert.Equal(t, 1, stats.Things.Updated, "Things.Updated")
	assert.Equal(t, 3, stats.Things.Unchanged, "Things.Unchanged")

	assert.Equal(t, 1, stats.Properties.Added, "Properties.Added")
	assert.Equal(t, 1, stats.Properties.Updated, "Properties.Updated")
	assert.Equal(t, 1, stats.Properties.Removed, "Properties.Removed")
	assert.Equal(t, 1, stats.Properties.Unchanged, "Properties.Unchanged")

	assert.Equal(t, 1, stats.Edges.Added, "Edges.Added")
	assert.Equal(t, 1, stats.Edges.Updated, "Edges.Updated")
	assert.Equal(t, 1, stats.Edges.Removed, "Edges.Removed")
	assert.Equal(t, 1, stats.Edges.Unchanged, "Edges.Unchanged")
}

// TestPushStatsEmptyParent — first sync from an empty remote: every local row
// appears as inserted in the delta. The seeding case is what the user sees on
// `things sync setup` against a fresh remote.
func TestPushStatsEmptyParent(t *testing.T) {
	fx := newMergeFixture(t)
	mergeInsertThing(t, fx.localConn, "01a", "A", 1000, "01actor-l")
	mergeInsertThing(t, fx.localConn, "01b", "B", 1000, "01actor-l")
	mergeInsertProperty(t, fx.localConn, "01a", "priority", `"high"`, 1000, "01actor-l", 0, "")
	mergeInsertEdge(t, fx.localConn, "01a", "01b", "blocks", 1000, "01actor-l", 0, "")

	stats := pushStatsNow(t, fx)
	assert.Equal(t, 2, stats.Things.Added, "Things.Added")
	assert.Equal(t, 0, stats.Things.Updated, "Things.Updated")
	assert.Equal(t, 0, stats.Things.Unchanged, "Things.Unchanged")
	assert.Equal(t, 1, stats.Properties.Added, "Properties.Added")
	assert.Equal(t, 0, stats.Properties.Unchanged, "Properties.Unchanged")
	assert.Equal(t, 1, stats.Edges.Added, "Edges.Added")
	assert.Equal(t, 0, stats.Edges.Unchanged, "Edges.Unchanged")
}

// Changes are append-only by ID: rows in main but not in parent count as
// inserted, rows in both count as unchanged. Mirror of TestMergeChangesAppendOnly.
func TestPushStatsChangesAppendOnly(t *testing.T) {
	fx := newMergeFixture(t)
	mergeInsertThing(t, fx.localConn, "01a", "A", 500, "01actor-l")
	mergeInsertThing(t, fx.remoteConn, "01a", "A", 500, "01actor-r")
	mergeInsertChange(t, fx.localConn, "01chg-shared", "01a", 1000, "create")
	mergeInsertChange(t, fx.remoteConn, "01chg-shared", "01a", 1000, "create")
	// Main has a change row the parent doesn't — outbound insert.
	mergeInsertChange(t, fx.localConn, "01chg-new", "01a", 2000, "update")

	stats := pushStatsNow(t, fx)
	assert.Equal(t, 1, stats.Changes.Added, "Changes.Added")
	assert.Equal(t, 1, stats.Changes.Unchanged, "Changes.Unchanged")
}

// Facets follow LWW like properties/edges. Main's tombstone wins over the
// parent's older live row → removed.
func TestPushStatsFacetsLWWTombstoneWins(t *testing.T) {
	fx := newMergeFixture(t)
	mergeInsertFacet(t, fx.localConn, "area", 2000, "01actor-l", 2000, "01actor-l")
	mergeInsertFacet(t, fx.remoteConn, "area", 1000, "01actor-r", 0, "")

	stats := pushStatsNow(t, fx)
	assert.Equal(t, 1, stats.Facets.Removed, "Facets.Removed")
}
