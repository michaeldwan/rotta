package db

import (
	"context"
	"path/filepath"
	"strings"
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

// mergeInsertThingHost writes a thing with an explicit updated_host, the column
// the things-table LWW tiebreaks on. updated_by is set too so a test can show
// the actor no longer affects the merge.
func mergeInsertThingHost(t *testing.T, conn *sqlite.Conn, id, title string, updatedAt int64, updatedBy, updatedHost string) {
	t.Helper()
	err := sqlitex.ExecuteTransient(conn,
		"INSERT INTO things (id, title, body, status, created_at, updated_at, updated_by, updated_host) VALUES (?, ?, '', 'observed', ?, ?, ?, ?)",
		&sqlitex.ExecOptions{Args: []any{id, title, updatedAt, updatedAt, updatedBy, updatedHost}})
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
		"INSERT INTO edges (source_id, target_id, type, created_at, created_by, updated_at, updated_by, deleted_at, deleted_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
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
	mergeSeedHomeThing(t, conn, thingID)
	err := sqlitex.ExecuteTransient(conn,
		"INSERT INTO comments (id, thing_id, title, body, created_at, created_by, session, updated_at, updated_by, deleted_at) VALUES (?, ?, '', ?, ?, '01actor', '', ?, ?, ?)",
		&sqlitex.ExecOptions{Args: []any{id, thingID, body, updatedAt, updatedAt, updatedBy, dat}})
	require.NoError(t, err, "insert comment %s", id)
}

// mergeSeedHomeThing seeds a comment's home thing so the comment's thing_id FK
// resolves. INSERT OR IGNORE keeps both sides' seed identical and idempotent
// across the local/remote calls, so it never perturbs the things merge stats.
func mergeSeedHomeThing(t *testing.T, conn *sqlite.Conn, thingID string) {
	t.Helper()
	require.NoError(t, sqlitex.ExecuteTransient(conn,
		"INSERT OR IGNORE INTO things (id, title, body, status, created_at, updated_at, updated_by) VALUES (?, '', '', 'planned', 1, 1, '01actor')",
		&sqlitex.ExecOptions{Args: []any{thingID}}))
}

// mergeInsertTaggedComment writes a comment carrying a status-transition tag
// (from_status/to_status), the shape UpdateThing produces when it routes a
// status flip's message to a comment. Used to prove the merge upsert carries
// both tag columns across a sync boundary.
func mergeInsertTaggedComment(t *testing.T, conn *sqlite.Conn, id, thingID, body string, updatedAt int64, updatedBy, from, to string) {
	t.Helper()
	mergeSeedHomeThing(t, conn, thingID)
	err := sqlitex.ExecuteTransient(conn,
		"INSERT INTO comments (id, thing_id, title, body, created_at, created_by, session, updated_at, updated_by, deleted_at, from_status, to_status) VALUES (?, ?, '', ?, ?, '01actor', '', ?, ?, NULL, ?, ?)",
		&sqlitex.ExecOptions{Args: []any{id, thingID, body, updatedAt, updatedAt, updatedBy, from, to}})
	require.NoError(t, err, "insert tagged comment %s", id)
}

func mergeNow(t *testing.T, fx *mergeFixture) SyncStats {
	t.Helper()
	// Detach the remote conn so its WAL is fully flushed before we ATTACH it
	// from the local conn. Close the conn but keep the file.
	fx.remoteClose()
	stats, err := Merge(context.Background(), fx.local, fx.remotePath)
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

// localThingTitle reads back the title of a things row from the local conn.
func localThingTitle(t *testing.T, fx *mergeFixture, id string) string {
	t.Helper()
	var title string
	require.NoError(t, QueryRow(fx.localConn, "SELECT title FROM things WHERE id = ?", func(stmt *sqlite.Stmt) error {
		title = stmt.ColumnText(0)
		return nil
	}, id))
	return title
}

func TestMergeThingTieHostBreak(t *testing.T) {
	fx := newMergeFixture(t)
	// Same updated_at; remote host lexically larger -> remote wins.
	mergeInsertThingHost(t, fx.localConn, "01a", "local-A", 1000, "01actor", "host-aa")
	mergeInsertThingHost(t, fx.remoteConn, "01a", "remote-A", 1000, "01actor", "host-zz")

	mergeNow(t, fx)
	assert.Equal(t, "remote-A", localThingTitle(t, fx, "01a"), "lexically-larger host wins")
}

// TestMergeThingActorTieNoRevert reproduces incident 2026-05-17 (1vbn8jtcbsdwvkkh):
// a local edit that changes only updated_by, at equal updated_at and equal
// updated_host, must NOT revert to the remote on merge. The actor is not a
// replica identity, so it can no longer break the tie.
func TestMergeThingActorTieNoRevert(t *testing.T) {
	fx := newMergeFixture(t)
	// Same updated_at, same host; only the actor differs and the remote's sorts
	// lexically higher. Pre-fix this reverted local-A to remote-A.
	mergeInsertThingHost(t, fx.localConn, "01a", "local-A", 1000, "01actor-aa", "host-1")
	mergeInsertThingHost(t, fx.remoteConn, "01a", "remote-A", 1000, "01actor-zz", "host-1")

	mergeNow(t, fx)
	assert.Equal(t, "local-A", localThingTitle(t, fx, "01a"), "actor-only difference must not revert the local edit")
}

// TestMergeThingHostConvergesBothDirections asserts a differing-updated_host pair
// at equal updated_at converges to the same winner regardless of sync direction.
func TestMergeThingHostConvergesBothDirections(t *testing.T) {
	// Direction 1: remote = host-zz, local = host-aa.
	fx := newMergeFixture(t)
	mergeInsertThingHost(t, fx.localConn, "01a", "host-aa-row", 1000, "01actor-l", "host-aa")
	mergeInsertThingHost(t, fx.remoteConn, "01a", "host-zz-row", 1000, "01actor-r", "host-zz")
	mergeNow(t, fx)
	assert.Equal(t, "host-zz-row", localThingTitle(t, fx, "01a"), "higher host wins, direction 1")

	// Direction 2: roles swapped — local = host-zz, remote = host-aa. Same winner.
	fx2 := newMergeFixture(t)
	mergeInsertThingHost(t, fx2.localConn, "01a", "host-zz-row", 1000, "01actor-l", "host-zz")
	mergeInsertThingHost(t, fx2.remoteConn, "01a", "host-aa-row", 1000, "01actor-r", "host-aa")
	mergeNow(t, fx2)
	assert.Equal(t, "host-zz-row", localThingTitle(t, fx2, "01a"), "higher host wins, direction 2")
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

// A transition comment's from_status/to_status tags must survive the merge. The
// data-loss bug this guards: upsertComments once omitted both columns from its
// INSERT/SELECT lists and the DO UPDATE SET clause, so every pull reset the tags
// to NULL — silently demoting a tagged close-narration comment to a freestanding
// one across the sync boundary.
func TestMergeCommentCarriesTransitionTags(t *testing.T) {
	fx := newMergeFixture(t)
	mergeInsertTaggedComment(t, fx.remoteConn, "01c", "01a", "closed it", 1000, "01actor-r", "active", "done")

	stats := mergeNow(t, fx)
	assert.Equal(t, 1, stats.Comments.Added, "remote tagged comment is inserted")

	got, err := GetOwnComments(fx.localConn, "01a")
	require.NoError(t, err)
	require.Len(t, got, 1)
	assert.Equal(t, Status("active"), got[0].FromStatus, "from_status must survive the merge")
	assert.Equal(t, Status("done"), got[0].ToStatus, "to_status must survive the merge")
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

// The migration-013 cutover: a machine that ran 013 carries a tombstone on the
// duplicate created_by property (deleted_at = updated_at + 1, see the migration);
// a peer that has NOT run 013 yet still has the live property at the same
// updated_at. This is the one load-bearing claim in 013's comment — the tombstone
// must win the merge so the property is not resurrected, and a second merge must be
// a no-op. The reverse direction (the tombstone propagating to the un-migrated
// peer) is ordinary tombstone push, covered by the tombstone tests above.
func TestMergeProperty013TombstoneSurvivesUnmigratedPeer(t *testing.T) {
	fx := newMergeFixture(t)
	mergeInsertThing(t, fx.localConn, "01a", "A", 500, "01actor-shared")
	mergeInsertThing(t, fx.remoteConn, "01a", "A", 500, "01actor-shared")

	// Local = migrated: created_by tombstoned with the 013 shape. Remote =
	// un-migrated: the same property still live at the same updated_at.
	mergeInsertProperty(t, fx.localConn, "01a", "created_by", `"md"`, 1000, "x", 1001, "migration_013")
	mergeInsertProperty(t, fx.remoteConn, "01a", "created_by", `"md"`, 1000, "x", 0, "")

	mergeNow(t, fx)
	var aliveCount int
	QueryRow(fx.localConn,
		"SELECT COUNT(*) FROM properties WHERE thing_id = ? AND key = ? AND deleted_at IS NULL",
		func(stmt *sqlite.Stmt) error { aliveCount = int(stmt.ColumnInt64(0)); return nil },
		"01a", "created_by")
	assert.Equal(t, 0, aliveCount, "the 013 tombstone must not be resurrected by an un-migrated peer's live row")

	// A second merge against the still-un-migrated peer changes nothing.
	stats := mergeNow(t, fx)
	assert.Equal(t, 0, stats.Properties.Updated, "second merge is a no-op")
	assert.Equal(t, 0, stats.Properties.Removed, "second merge is a no-op")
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

// TestMergeUpsertColumnSetEqualsSchema is the structural guard behind the
// generic upsert: each synced table's INSERT carries exactly the columns the
// live schema declares — no more, no less. It parses the column list out of the
// SQL the builder actually emits and compares it to PRAGMA table_info. The old
// hand-written upserts named a fixed list (comments once omitted
// from_status/to_status), so they'd fail this — the emitted INSERT would miss a
// schema column.
func TestMergeUpsertColumnSetEqualsSchema(t *testing.T) {
	fx := newMergeFixture(t)
	for _, tbl := range []classTable{tblThings, tblProperties, tblEdges, tblComments, tblFacets, tblGoals, tblStamps} {
		cols, err := TableColumns(fx.localConn, tbl.name)
		require.NoError(t, err, "table_info(%s)", tbl.name)
		schema := ColumnNames(cols)

		sql := buildUpsertSQL(tbl, schema)
		got := insertColumnList(t, sql)
		assert.ElementsMatch(t, schema, got,
			"upsert %s INSERT column list must equal PRAGMA table_info", tbl.name)
	}
}

// TestClassTablePKMatchesSchema pins each classTable.pk to the live schema's
// primary key, in key order. classTable.pk is the one value the generic upsert
// still hand-writes — it's needed at package-init, where there's no conn to
// introspect — and it drives both the upsert (ON CONFLICT target + join) and the
// classifier (join + IS NULL checks). A migration that changes a table's PK
// membership would leave pk silently stale with no compile signal; this test is
// that signal. It's the PK-drift counterpart to TestMergeUpsertColumnSetEqualsSchema.
func TestClassTablePKMatchesSchema(t *testing.T) {
	fx := newMergeFixture(t)
	for _, tbl := range []classTable{tblThings, tblProperties, tblEdges, tblComments, tblFacets, tblGoals, tblStamps} {
		cols, err := TableColumns(fx.localConn, tbl.name)
		require.NoError(t, err, "table_info(%s)", tbl.name)
		assert.Equal(t, PKColumns(cols), tbl.pk,
			"classTable %s pk must equal the schema primary key, in key order", tbl.name)
	}
}

// insertColumnList pulls the column names out of the `INSERT INTO … (a, b, c)`
// header so the test reads the builder's actual output rather than re-deriving
// it. A hand-written upsert with a stale list would yield a different set here.
func insertColumnList(t *testing.T, sql string) []string {
	t.Helper()
	open := strings.Index(sql, "(")
	shut := strings.Index(sql, ")")
	require.True(t, open >= 0 && shut > open, "INSERT header not found in %q", sql)
	var names []string
	for raw := range strings.SplitSeq(sql[open+1:shut], ",") {
		names = append(names, strings.Trim(strings.TrimSpace(raw), `"`))
	}
	return names
}

// TestMergeCarriesNewSyncedColumnUnnamed is the round-trip proof for condition 3:
// a column added to a synced table after this code was written survives a merge
// without being named anywhere in merge.go. We ALTER both DBs to add a column the
// builder has never heard of, set it on the remote, merge, and read it back
// locally. The old hand-written upserts named a fixed column list, so the new
// column would silently drop — this test fails against them.
func TestMergeCarriesNewSyncedColumnUnnamed(t *testing.T) {
	fx := newMergeFixture(t)

	for _, conn := range []*sqlite.Conn{fx.localConn, fx.remoteConn} {
		require.NoError(t, sqlitex.ExecuteTransient(conn,
			"ALTER TABLE things ADD COLUMN brand_new TEXT NOT NULL DEFAULT ''", nil))
	}
	// Remote holds the only copy of the thing, carrying a value in the new column.
	require.NoError(t, sqlitex.ExecuteTransient(fx.remoteConn,
		"INSERT INTO things (id, title, body, status, created_at, updated_at, updated_by, brand_new) VALUES ('01a', 'A', '', 'observed', 1000, 1000, '01actor-r', 'rides-the-merge')",
		nil))

	mergeNow(t, fx)

	var got string
	require.NoError(t, QueryRow(fx.localConn,
		"SELECT brand_new FROM things WHERE id = ?",
		func(stmt *sqlite.Stmt) error { got = stmt.ColumnText(0); return nil }, "01a"))
	assert.Equal(t, "rides-the-merge", got,
		"a newly-added synced column must merge across without being named in merge.go")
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

// mergeInsertGoal seeds a goal, authoring content_digest exactly as the Go path
// does (via the things_content_digest SQL scalar over outcome + 'verify'), so a
// merged goal carries the same staleness key a real write would.
func mergeInsertGoal(t *testing.T, conn *sqlite.Conn, id, thingID, outcome string, position int, updatedAt int64, updatedBy string) {
	t.Helper()
	mergeSeedHomeThing(t, conn, thingID)
	require.NoError(t, Exec(conn,
		"INSERT INTO goals (id, thing_id, outcome, verification, position, content_digest, created_at, updated_at, updated_by) VALUES (?, ?, ?, 'verify', ?, things_content_digest(?, 'verify'), 1, ?, ?)",
		id, thingID, outcome, position, outcome, updatedAt, updatedBy))
}

// mergeEditGoalOutcome rewrites a goal's outcome and recomputes content_digest,
// mirroring the Go author path (a raw UPDATE fires no trigger, so the digest must
// be rewritten with the text).
func mergeEditGoalOutcome(t *testing.T, conn *sqlite.Conn, goalID, outcome string, updatedAt int64, updatedBy string) {
	t.Helper()
	require.NoError(t, Exec(conn,
		"UPDATE goals SET outcome = ?, content_digest = things_content_digest(?, 'verify'), updated_at = ?, updated_by = ? WHERE id = ?",
		outcome, outcome, updatedAt, updatedBy, goalID))
}

// mergeInsertStamp binds bound_digest to the goal's current content_digest, as
// CreateStamp does — the frozen copy the stamp blessed.
func mergeInsertStamp(t *testing.T, conn *sqlite.Conn, id, goalID string, createdAt int64, actor string) {
	t.Helper()
	require.NoError(t, Exec(conn,
		"INSERT INTO stamps (id, goal_id, verdict, actor, bound_digest, created_at) VALUES (?, ?, 'approved', ?, (SELECT content_digest FROM goals WHERE id = ?), ?)",
		id, goalID, actor, goalID, createdAt))
}

// A merge carries each goal's content_digest and each stamp's bound_digest on the
// winning row, so an approval a peer authored against its own text stays fresh
// after the merge — the digests move together, nothing re-binds them.
func TestMergeGoalsPreserveDigestFreshness(t *testing.T) {
	fx := newMergeFixture(t)
	for _, conn := range []*sqlite.Conn{fx.localConn, fx.remoteConn} {
		mergeInsertGoal(t, conn, "goal-1", "owner", "one", 1, 1000, "seed")
		mergeInsertGoal(t, conn, "goal-2", "owner", "two", 2, 1000, "seed")
	}

	mergeEditGoalOutcome(t, fx.localConn, "goal-1", "one-local", 2000, "local")
	mergeInsertStamp(t, fx.localConn, "stamp-1", "goal-1", 2100, "local")
	mergeEditGoalOutcome(t, fx.remoteConn, "goal-2", "two-remote", 2000, "remote")
	mergeInsertStamp(t, fx.remoteConn, "stamp-2", "goal-2", 2100, "remote")

	stats := mergeNow(t, fx)
	assert.Equal(t, 1, stats.Goals.Updated)
	assert.Equal(t, 1, stats.Stamps.Added)

	goals, err := GetGoals(fx.localConn, "owner")
	require.NoError(t, err)
	require.Len(t, goals, 2)
	for _, goal := range goals {
		assert.Equal(t, "approved", goal.State, goal.ID)
		assert.False(t, goal.IsStale, goal.ID)
	}
}

// The regression this leaf kills: merging a remote stamp must NOT re-bind it to
// the local goal's current digest and thereby un-stale an approval the goal was
// edited past. Local approved goal-1, then edited it (now stale); remote holds
// only the older stamp. After the merge the goal is still stale, because
// bound_digest is an immutable authored column no trigger recomputes.
func TestMergeRemoteStampDoesNotResurrectStaleApproval(t *testing.T) {
	fx := newMergeFixture(t)
	for _, conn := range []*sqlite.Conn{fx.localConn, fx.remoteConn} {
		mergeInsertGoal(t, conn, "goal-1", "owner", "one", 1, 1000, "seed")
		mergeInsertStamp(t, conn, "stamp-1", "goal-1", 1100, "seed")
	}
	// Local edits the goal past its approval — now stale locally.
	mergeEditGoalOutcome(t, fx.localConn, "goal-1", "one-edited", 2000, "local")
	require.True(t, goalByID(t, fx.localConn, "owner", "goal-1").IsStale, "stale before merge")

	mergeNow(t, fx)

	assert.True(t, goalByID(t, fx.localConn, "owner", "goal-1").IsStale,
		"merging the remote copy of the stamp must not un-stale the locally-edited goal")
}

// The migration-port divergence this leaf's stamps tiebreak exists for: two
// peers independently run migration 025 while holding an unsynced, diverged
// edit to the same goal, so they port the SAME append-only stamp row (identical
// id/created_at/actor — a migration never mints a new stamp id) to two DIFFERENT
// bound_digest values. That tie is invisible to the (created_at, actor)
// tiebreak alone, since the row is never touched by a later local write the way
// an editable row is — without a further tiebreak it would split forever. Model
// the divergent port directly (rather than running the migration twice) by
// seeding the same stamp id with two different bound_digest values, one real
// digest and one the x'00' sentinel migration 025 binds when it can't tell
// whether the current text is what the stamp blessed.
func TestMergeStampBoundDigestTiebreakConvergesRealDigestOverSentinel(t *testing.T) {
	fx := newMergeFixture(t)
	realDigest := ContentDigest("one", "verify")
	for _, conn := range []*sqlite.Conn{fx.localConn, fx.remoteConn} {
		mergeSeedHomeThing(t, conn, "owner")
		require.NoError(t, Exec(conn,
			"INSERT INTO goals (id, thing_id, outcome, verification, position, content_digest, created_at, updated_at, updated_by) VALUES ('goal-1', 'owner', 'one', 'verify', 1, ?, 1000, 1000, 'seed')",
			realDigest))
	}
	// Local, migrating while it still held stale-relative-to-then-current-text
	// data, ported the stamp to the sentinel (permanently stale); remote ported
	// the SAME stamp id/created_at/actor as fresh (real digest). mergeNow merges
	// remote INTO local (remote is the upsert source, local the destination), so
	// this is the direction that actually exercises the tiebreak: for local to
	// change at all, the incoming remote row must win the tie against local's
	// existing row.
	require.NoError(t, Exec(fx.localConn,
		"INSERT INTO stamps (id, goal_id, verdict, actor, bound_digest, created_at) VALUES ('stamp-1', 'goal-1', 'approved', 'seed', x'00', 1100)"))
	require.NoError(t, Exec(fx.remoteConn,
		"INSERT INTO stamps (id, goal_id, verdict, actor, bound_digest, created_at) VALUES ('stamp-1', 'goal-1', 'approved', 'seed', ?, 1100)",
		realDigest))

	mergeNow(t, fx)

	assert.False(t, goalByID(t, fx.localConn, "owner", "goal-1").IsStale,
		"the incoming real digest must win the tiebreak over local's sentinel, converging local from stale to fresh")
	var boundDigest []byte
	require.NoError(t, QueryRow(fx.localConn, "SELECT bound_digest FROM stamps WHERE id = 'stamp-1'",
		func(stmt *sqlite.Stmt) error {
			boundDigest = make([]byte, stmt.ColumnLen(0))
			stmt.ColumnBytes(0, boundDigest)
			return nil
		}))
	assert.Equal(t, realDigest, boundDigest, "local now holds the winning (real-digest) copy of the row")
}

func TestMergeConcurrentGoalAppendsHaveContiguousReadPositions(t *testing.T) {
	fx := newMergeFixture(t)
	mergeInsertGoal(t, fx.localConn, "goal-a", "owner", "local", 1, 1000, "local")
	mergeInsertGoal(t, fx.remoteConn, "goal-b", "owner", "remote", 1, 1000, "remote")

	mergeNow(t, fx)

	// Both goals now persist stored position 1 (each device's local append),
	// simulating the offline-collision this ticket is about. GetGoals — the
	// single-thing path show/GetThing use — must renumber them contiguous 1..N.
	goals, err := GetGoals(fx.localConn, "owner")
	require.NoError(t, err)
	require.Len(t, goals, 2)
	assert.Equal(t, []int{1, 2}, []int{goals[0].Position, goals[1].Position})
	assert.Equal(t, []string{"goal-a", "goal-b"}, []string{goals[0].ID, goals[1].ID})

	// ListThings/tree/ready go through attachGoalsBulk, the divergent pair this
	// ticket is about: it must renumber the same raw stored positions the same
	// way, so a caller sees identical position values whichever path answered.
	things, err := ListThings(fx.localConn, ListParams{})
	require.NoError(t, err)
	var owner *Thing
	for i := range things {
		if things[i].ID == "owner" {
			owner = &things[i]
		}
	}
	require.NotNil(t, owner, "owner thing present in ListThings")
	assert.Equal(t, goals, owner.Goals, "GetGoals (single-thing) and attachGoalsBulk (ListThings) must agree on every field, position included")
}
