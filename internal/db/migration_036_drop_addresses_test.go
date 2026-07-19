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

const migration036 = "036_drop_addresses.sql"

// seed036 builds a pre-036 store carrying every shape the migration has to
// handle, and returns a connection to the store with 036 applied. Seeding
// pre-036 is the whole point: `addresses` is gone from the enum afterwards, so
// these rows can't be created through the Go API at all.
func seed036(t *testing.T, seed func(exec func(q string, args ...any))) (*DB, *sqlite.Conn) {
	t.Helper()
	ctx := context.Background()
	path := filepath.Join(t.TempDir(), "test.db")

	pool := openBefore(t, path, migration036)
	conn, err := pool.Get(ctx)
	require.NoError(t, err)
	seed(func(q string, args ...any) {
		t.Helper()
		require.NoError(t, sqlitex.ExecuteTransient(conn, q, &sqlitex.ExecOptions{Args: args}), "seed %q", q)
	})
	pool.Put(conn)
	require.NoError(t, pool.Close())

	d, err := Open(path)
	require.NoError(t, err, "apply migration 036")
	t.Cleanup(func() { d.Close() })
	conn, err = d.Conn(ctx)
	require.NoError(t, err)
	t.Cleanup(func() { d.Put(conn) })
	return d, conn
}

// Every `addresses` edge becomes a `relates_to`, tombstones included, keeping
// its own liveness. relates_to is lossy on purpose — it keeps "A relates to X"
// and drops "A resolves X" — but no row may keep a type the enum no longer has.
func TestMigration036ConvertsAddressesToRelatesTo(t *testing.T) {
	_, conn := seed036(t, func(exec func(string, ...any)) {
		exec(`INSERT INTO things (id, title, body, status, created_at, updated_at, created_by, updated_by) VALUES
			('t036a', 'the fix', '', 'done', 1000, 1000, 'md', 'md'),
			('t036b', 'the complaint', '', 'observed', 1000, 1000, 'md', 'md'),
			('t036c', 'another', '', 'observed', 1000, 1000, 'md', 'md')`)
		exec(`INSERT INTO edges (source_id, target_id, type, created_at, deleted_at) VALUES
			('t036a', 't036b', 'addresses', 1000, NULL),
			('t036a', 't036c', 'addresses', 1000, 5000)`)
	})

	assert.Zero(t, scanInt(t, conn, "SELECT count(*) FROM edges WHERE type = 'addresses'"),
		"no row may keep a type the enum no longer has")
	assert.Equal(t, int64(1), scanInt(t, conn,
		"SELECT count(*) FROM edges WHERE type = 'relates_to' AND deleted_at IS NULL"),
		"the live addresses edge converts and stays live")
	assert.Equal(t, int64(1), scanInt(t, conn,
		"SELECT count(*) FROM edges WHERE type = 'relates_to' AND deleted_at = 5000"),
		"the tombstoned one converts and stays tombstoned, keeping its deleted_at")
}

// The primary key is (source_id, target_id, type), so a pair already carrying
// BOTH an addresses and a relates_to edge cannot hold two relates_to rows — a
// bare `UPDATE edges SET type='relates_to'` would fail the PK on exactly those
// pairs. They merge instead, and live wins over tombstoned in both directions.
func TestMigration036MergesCollidingRelatesToEdges(t *testing.T) {
	_, conn := seed036(t, func(exec func(string, ...any)) {
		exec(`INSERT INTO things (id, title, body, status, created_at, updated_at, created_by, updated_by) VALUES
			('t036src1', 'live addresses, dead relates_to', '', 'observed', 1000, 1000, 'md', 'md'),
			('t036src2', 'dead addresses, live relates_to', '', 'observed', 1000, 1000, 'md', 'md'),
			('t036src3', 'both live', '', 'observed', 1000, 1000, 'md', 'md'),
			('t036src4', 'both dead', '', 'observed', 1000, 1000, 'md', 'md'),
			('t036tgt', 'the target', '', 'observed', 1000, 1000, 'md', 'md')`)
		// All four liveness combinations a colliding pair can take.
		exec(`INSERT INTO edges (source_id, target_id, type, created_at, deleted_at) VALUES
			('t036src1', 't036tgt', 'addresses', 1000, NULL),
			('t036src1', 't036tgt', 'relates_to', 1000, 5000),
			('t036src2', 't036tgt', 'addresses', 1000, 5000),
			('t036src2', 't036tgt', 'relates_to', 1000, NULL),
			('t036src3', 't036tgt', 'addresses', 1000, NULL),
			('t036src3', 't036tgt', 'relates_to', 1000, NULL),
			('t036src4', 't036tgt', 'addresses', 1000, 5000),
			('t036src4', 't036tgt', 'relates_to', 1000, 5000)`)
	})

	assert.Zero(t, scanInt(t, conn, "SELECT count(*) FROM edges WHERE type = 'addresses'"),
		"the colliding addresses rows are dropped, not left behind")

	// The live addresses edge means the link is live, so its tombstoned
	// relates_to twin is resurrected. This is the pair that pins the statement
	// ORDER: if the DELETE ran before the resurrect, it would drop the live
	// addresses row first, the resurrect would find nothing, and the link would
	// silently stay dead.
	assert.Zero(t, scanInt(t, conn,
		"SELECT count(*) FROM edges WHERE source_id = 't036src1' AND deleted_at IS NOT NULL"),
		"a live addresses edge resurrects its tombstoned relates_to twin")
	// The live relates_to already carries the link; the dead addresses row adds
	// nothing and must not un-live it.
	assert.Zero(t, scanInt(t, conn,
		"SELECT count(*) FROM edges WHERE source_id = 't036src2' AND deleted_at IS NOT NULL"),
		"a tombstoned addresses edge leaves its live relates_to twin alone")
	assert.Zero(t, scanInt(t, conn,
		"SELECT count(*) FROM edges WHERE source_id = 't036src3' AND deleted_at IS NOT NULL"),
		"both live collapses to one live relates_to")
	// The silent-failure shape: nothing here is live, so a resurrect that
	// over-matched would revive a link both sides had deleted, and no error
	// would ever surface.
	assert.Equal(t, int64(1), scanInt(t, conn,
		"SELECT count(*) FROM edges WHERE source_id = 't036src4' AND deleted_at = 5000"),
		"both tombstoned stays tombstoned, keeping its deleted_at")

	assert.Equal(t, int64(4), scanInt(t, conn, "SELECT count(*) FROM edges"),
		"each pair keeps exactly one row")
}

// The evidence branch sat above `ELSE status` in the view, so a canceled thing
// whose addressers had all landed read `addressed` — the machinery renamed a
// deliberate cancel and hid it. Removing the branch is what makes the status a
// person authored read back as itself.
func TestMigration036CanceledEvidenceStopsReadingAddressed(t *testing.T) {
	_, conn := seed036(t, func(exec func(string, ...any)) {
		exec(`INSERT INTO things (id, title, body, status, created_at, updated_at, created_by, updated_by) VALUES
			('t036fix', 'the fix', '', 'done', 1000, 1000, 'md', 'md'),
			('t036canceled', 'we decided not to', '', 'canceled', 1000, 1000, 'md', 'md')`)
		exec(`INSERT INTO edges (source_id, target_id, type, created_at) VALUES
			('t036fix', 't036canceled', 'addresses', 1000)`)
	})

	got, err := GetThing(conn, "t036canceled")
	require.NoError(t, err)
	assert.Equal(t, Frontier(StatusCanceled), got.Frontier,
		"a canceled thing reads canceled — nothing derived overwrites the status a person authored")
}

// An open addresser used to suppress its target's readiness (the addresses arm
// of blocked_flag) and name itself as an `open_addresser` reason. Both are gone:
// the converted relates_to is tangential and gates nothing.
func TestMigration036OpenAddresserNoLongerBlocks(t *testing.T) {
	_, conn := seed036(t, func(exec func(string, ...any)) {
		exec(`INSERT INTO things (id, title, body, status, created_at, updated_at, created_by, updated_by) VALUES
			('t036open', 'still in flight', '', 'observed', 1000, 1000, 'md', 'md'),
			('t036target', 'the target', '', 'observed', 1000, 1000, 'md', 'md')`)
		exec(`INSERT INTO goals (id, thing_id, outcome, verification, position, created_at, updated_at, created_by, updated_by) VALUES
			('g036target', 't036target', 'ship it', 'run the check', 1, 1000, 1000, 'md', 'md')`)
		exec(`INSERT INTO stamps (id, goal_id, verdict, note, actor, created_at, write_order) VALUES
			('s036approve', 'g036target', 'approved', '', 'md', 2000, 1)`)
		exec(`INSERT INTO edges (source_id, target_id, type, created_at) VALUES
			('t036open', 't036target', 'addresses', 1000)`)
	})

	got, err := GetThing(conn, "t036target")
	require.NoError(t, err)
	assert.Equal(t, FrontierReady, got.Frontier, "a tangential relates_to gates nothing")
	assert.Empty(t, got.FrontierReasons, "open_addresser is not a reason any more")

	assert.Equal(t, TargetSchemaVersion(), int(scanInt(t, conn, "PRAGMA user_version")))
}
