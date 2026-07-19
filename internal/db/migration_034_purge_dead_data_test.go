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

const migration034 = "034_purge_dead_data.sql"

// seed034 builds a store shaped like the live one at the time 034 was written:
// tombstoned rows in each of the six tables this migration sweeps, a tombstoned thing
// whose own rows are still live (they go with it), a live thing carrying
// tombstoned rows (only those go), and a stamp on a tombstoned goal to exercise
// the goals -> stamps cascade. Returns an open connection to the migrated store.
func seed034(t *testing.T) *sqlite.Conn {
	t.Helper()
	ctx := context.Background()
	path := filepath.Join(t.TempDir(), "test.db")

	pool := openBefore(t, path, migration034)
	conn, err := pool.Get(ctx)
	require.NoError(t, err)
	exec := func(q string, args ...any) {
		t.Helper()
		require.NoError(t, sqlitex.ExecuteTransient(conn, q, &sqlitex.ExecOptions{Args: args}), "seed %q", q)
	}

	exec(`INSERT INTO things (id, title, status, created_at, updated_at, deleted_at) VALUES
		-- Work that matters now. Nothing below may touch these.
		('t034keep',     'live work',        'observed', 1000, 1000, NULL),
		('t034keep2',    'more live work',   'observed', 1000, 1000, NULL),
		-- A tombstoned thing. It and everything homed on it go.
		('t034tomb',     'deleted thing',    'observed', 1000, 1000, 2000)`)

	exec(`INSERT INTO edges (source_id, target_id, type, created_at, deleted_at) VALUES
		('t034keep2',        't034keep',         'blocks',        1000, NULL),  -- live edge between live things: survives
		('t034keep',         't034keep2',        'relates_to',    1000, 2000),  -- tombstoned edge on live things: goes
		('t034keep',         't034tomb',         'relates_to',    1000, NULL),  -- live edge into a tombstoned thing: cascades
		('t034keep',         't034keep2',        'contributes_to',1000, 2000)`) // the retired edge type, tombstoned between two live things

	exec(`INSERT INTO comments (id, thing_id, body, created_at, updated_at, deleted_at) VALUES
		('c034keep', 't034keep', 'still relevant', 1000, 1000, NULL),
		('c034tomb', 't034keep', 'deleted note',   1000, 1000, 2000),
		('c034home', 't034tomb', 'live note on a dead thing', 1000, 1000, NULL)`)

	exec(`INSERT INTO goals (id, thing_id, outcome, created_at, updated_at, deleted_at) VALUES
		('g034keep', 't034keep', 'ship it',   1000, 1000, NULL),
		('g034tomb', 't034keep', 'abandoned', 1000, 1000, 2000),
		('g034home', 't034tomb', 'live goal on a dead thing', 1000, 1000, NULL)`)

	exec(`INSERT INTO properties (thing_id, key, value, deleted_at) VALUES
		('t034keep', 'area',       '"status"', NULL),
		('t034keep', 'created_by', '"md"',     2000),  -- tombstoned property on a LIVE thing: only the direct sweep reaches it
		('t034tomb', 'area',       '"gone"',   NULL)`)

	// facets needs no seeding: 001_init seeds the spine facets, and by 034 both
	// priority (008) and scope (014) are tombstoned while area is still live —
	// real rows on both sides of the sweep. facets has no foreign key to things,
	// so only 034's own direct DELETE reaches those tombstones.

	// A stamp on the tombstoned goal g034tomb. It is unreachable once purged:
	// goals_current filters WHERE g.deleted_at IS NULL, so the goal can never be
	// revived or re-stamped. The migration's own DELETE FROM goals hard-deletes
	// g034tomb's row, and stamps.goal_id ON DELETE CASCADE takes this stamp with
	// it.
	exec(`INSERT INTO stamps (id, goal_id, verdict, created_at, deleted_at) VALUES
		('s034tomb', 'g034tomb', 'approved', 1000, NULL)`)

	pool.Put(conn)
	require.NoError(t, pool.Close())

	d, err := Open(path)
	require.NoError(t, err, "apply migration 034")
	t.Cleanup(func() { assert.NoError(t, d.Close()) })
	conn, err = d.Conn(ctx)
	require.NoError(t, err)
	t.Cleanup(func() { d.Put(conn) })
	return conn
}

// TestMigration034PurgesTombstones asserts no tombstoned row survives among the
// seeded t034/c034/g034 rows in any of the six tables this migration sweeps,
// and that the rows homed on a purged thing go with it via the foreign-key
// cascade rather than being left dangling. Scoped to the seeded rows (and,
// for facets, the two keys migration history actually tombstones) rather than
// the whole table: a later migration inserting or tombstoning an unrelated row
// must not make this claim about rows this fixture never touched.
func TestMigration034PurgesTombstones(t *testing.T) {
	conn := seed034(t)

	assert.Zero(t, scanInt(t, conn, "SELECT count(*) FROM things WHERE id LIKE 't034%' AND deleted_at IS NOT NULL"),
		"no seeded t034 thing carries a tombstone after the purge")
	assert.Zero(t, scanInt(t, conn, "SELECT count(*) FROM edges WHERE (source_id LIKE 't034%' OR target_id LIKE 't034%') AND deleted_at IS NOT NULL"),
		"no seeded t034 edge carries a tombstone after the purge")
	assert.Zero(t, scanInt(t, conn, "SELECT count(*) FROM comments WHERE id LIKE 'c034%' AND deleted_at IS NOT NULL"),
		"no seeded c034 comment carries a tombstone after the purge")
	assert.Zero(t, scanInt(t, conn, "SELECT count(*) FROM goals WHERE id LIKE 'g034%' AND deleted_at IS NOT NULL"),
		"no seeded g034 goal carries a tombstone after the purge")
	assert.Zero(t, scanInt(t, conn, "SELECT count(*) FROM properties WHERE thing_id LIKE 't034%' AND deleted_at IS NOT NULL"),
		"no seeded t034 property carries a tombstone after the purge")
	assert.Zero(t, scanInt(t, conn, "SELECT count(*) FROM facets WHERE key IN ('priority', 'scope') AND deleted_at IS NOT NULL"),
		"the priority/scope facets migration history tombstones are purged")

	assert.Equal(t, int64(1), scanInt(t, conn, "SELECT count(*) FROM facets WHERE key = 'area'"),
		"the live facet survives")

	assert.Zero(t, scanInt(t, conn, "SELECT count(*) FROM stamps WHERE id = 's034tomb'"),
		"a stamp on a purged goal is gone with it via the goals -> stamps cascade")

	assert.Zero(t, scanInt(t, conn, "SELECT count(*) FROM things WHERE id = 't034tomb'"),
		"the tombstoned thing is gone")
	for _, q := range []string{
		"SELECT count(*) FROM comments WHERE thing_id = 't034tomb'",
		"SELECT count(*) FROM goals WHERE thing_id = 't034tomb'",
		"SELECT count(*) FROM properties WHERE thing_id = 't034tomb'",
		"SELECT count(*) FROM edges WHERE source_id = 't034tomb' OR target_id = 't034tomb'",
	} {
		assert.Zerof(t, scanInt(t, conn, q), "nothing homed on the purged thing is left behind: %s", q)
	}

	assert.Equal(t, TargetSchemaVersion(), int(scanInt(t, conn, "PRAGMA user_version")))
}

// TestMigration034LeavesLiveWorkAlone is the other half of the bargain: the purge
// is aimed at dead data, so a live thing keeps its edges, comments, goals, and
// properties. Scoped to the seeded t034 rows rather than the whole table: a
// later migration inserting an unrelated thing or edge must not make this claim
// about rows this fixture never touched.
func TestMigration034LeavesLiveWorkAlone(t *testing.T) {
	conn := seed034(t)

	assert.Equal(t, int64(2), scanInt(t, conn, "SELECT count(*) FROM things WHERE id LIKE 't034%'"),
		"exactly the two live things survive, among the seeded t034 rows")
	assert.Equal(t, int64(1), scanInt(t, conn, "SELECT count(*) FROM things WHERE id = 't034keep'"))
	assert.Equal(t, int64(1), scanInt(t, conn, "SELECT count(*) FROM things WHERE id = 't034keep2'"))

	assert.Equal(t, int64(1), scanInt(t, conn, "SELECT count(*) FROM edges WHERE source_id LIKE 't034%' OR target_id LIKE 't034%'"),
		"only the live edge between two live things remains, among the seeded t034 rows")
	assert.Equal(t, int64(1), scanInt(t, conn,
		"SELECT count(*) FROM edges WHERE source_id = 't034keep2' AND target_id = 't034keep' AND type = 'blocks'"))

	assert.Equal(t, int64(1), scanInt(t, conn, "SELECT count(*) FROM comments WHERE id = 'c034keep'"),
		"a live comment on live work survives")
	assert.Equal(t, int64(1), scanInt(t, conn, "SELECT count(*) FROM goals WHERE id = 'g034keep'"),
		"a live goal on live work survives")
	// t034keep carries one live property and one tombstoned one. Only the live one
	// may survive: the sweep is per-row, not per-thing.
	assert.Equal(t, int64(1), scanInt(t, conn, "SELECT count(*) FROM properties WHERE thing_id = 't034keep'"),
		"a live property on live work survives")
	assert.Equal(t, int64(1), scanInt(t, conn,
		"SELECT count(*) FROM properties WHERE thing_id = 't034keep' AND key = 'area'"),
		"the surviving property is the live one, not the tombstoned created_by")
}

// TestMigration034PreservesRelinkRevive pins the scope line the leaf drew: this
// purges rows, it does not touch soft-delete. Deleting a link still tombstones
// its row, and re-creating it still revives that tombstone in place.
func TestMigration034PreservesRelinkRevive(t *testing.T) {
	conn := seed034(t)

	_, err := DeleteEdge(conn, "t034keep2", "t034keep", DeleteEdgeParams{Type: "blocks"})
	require.NoError(t, err)
	assert.Equal(t, int64(1), scanInt(t, conn,
		"SELECT count(*) FROM edges WHERE source_id = 't034keep2' AND deleted_at IS NOT NULL"),
		"unlink still soft-deletes rather than hard-deleting")

	_, err = CreateEdge(conn, "t034keep2", "t034keep", CreateEdgeParams{Type: "blocks"})
	require.NoError(t, err)
	assert.Equal(t, int64(1), scanInt(t, conn,
		"SELECT count(*) FROM edges WHERE source_id = 't034keep2' AND deleted_at IS NULL"),
		"relink revives the tombstoned row in place")
	// created_at is the falsifiable part. The PK makes a second row unrepresentable,
	// so counting rows proves nothing; the seeded created_at surviving is what shows
	// the upsert revived the original row instead of replacing it.
	assert.Equal(t, int64(1000), scanInt(t, conn,
		"SELECT created_at FROM edges WHERE source_id = 't034keep2' AND target_id = 't034keep'"),
		"the revived edge keeps its original created_at — the row was reused, not reinserted")
}
