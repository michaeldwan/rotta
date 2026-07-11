package git

import (
	"bytes"
	"context"
	"encoding/hex"
	"encoding/json"
	"path/filepath"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"zombiezen.com/go/sqlite"
	"zombiezen.com/go/sqlite/sqlitex"

	"github.com/michaeldwan/things/internal/db"
)

func openTestDB(t *testing.T, name string) *db.DB {
	t.Helper()
	path := filepath.Join(t.TempDir(), name)
	d, err := db.Open(path)
	require.NoError(t, err, "Open")
	t.Cleanup(func() { d.Close() })
	return d
}

// populate inserts a deterministic fixture used by both the golden and round-trip tests.
func populate(t *testing.T, d *db.DB) {
	t.Helper()
	conn, err := d.Conn(context.Background())
	require.NoError(t, err, "Conn")
	defer d.Put(conn)

	exec := func(q string, args ...any) {
		t.Helper()
		err := sqlitex.ExecuteTransient(conn, q, &sqlitex.ExecOptions{Args: args})
		require.NoError(t, err, "exec %q", q)
	}
	// Two things, one with a tombstoned property, one with a live edge.
	exec("INSERT INTO things (id, title, body, status, created_at, updated_at, updated_by) VALUES (?, 'Alpha', '', 'observed', 1000, 1500, '01actor-a')", "01a")
	exec("INSERT INTO things (id, title, body, status, created_at, updated_at, updated_by) VALUES (?, 'Beta',  '', 'observed', 1000, 1500, '01actor-a')", "01b")
	exec(`INSERT INTO properties (thing_id, key, value, updated_at, updated_by, deleted_at, deleted_by) VALUES (?, 'priority', '"high"', 1500, '01actor-a', NULL, NULL)`, "01a")
	exec(`INSERT INTO properties (thing_id, key, value, updated_at, updated_by, deleted_at, deleted_by) VALUES (?, 'rank',     '1',       1500, '01actor-a', 2000, '01actor-b')`, "01b")
	exec("INSERT INTO edges (source_id, target_id, type, created_at, created_by, updated_at, updated_by, deleted_at, deleted_by) VALUES (?, ?, 'blocks', 1500, '01actor-a', 1500, '01actor-a', NULL, NULL)", "01a", "01b")
	// Override one default facet to a non-default shape, plus tombstone another.
	exec(`UPDATE facets SET updated_at = 2000, updated_by = '01actor-a' WHERE key = 'area'`)
	exec(`UPDATE facets SET deleted_at = 3000, deleted_by = '01actor-a', updated_at = 3000, updated_by = '01actor-a' WHERE key = 'priority'`)
	// Two comments homed on 01a: one live (with provenance), one retracted —
	// exercising the deleted_at tombstone on the wire.
	exec(`INSERT INTO comments (id, thing_id, title, body, created_at, created_by, session, updated_at, updated_by, deleted_at) VALUES ('01cmt-a', '01a', '', 'a homed note', 1500, '01author', 'deadbeef', 1500, '01author', NULL)`)
	exec(`INSERT INTO comments (id, thing_id, title, body, created_at, created_by, session, updated_at, updated_by, deleted_at) VALUES ('01cmt-b', '01a', '', 'a retracted note', 1500, '01author', '', 1500, '01author', 4000)`)
	// One approved goal exercises both new wire tables and the BLOB digest
	// columns (content_digest / bound_digest) on the wire. The stamp binds the
	// goal's digest, so it reads fresh.
	exec(`INSERT INTO goals (id, thing_id, outcome, verification, position, content_digest, created_at, updated_at, updated_by) VALUES ('01goal', '01a', 'value', 'check', 1, things_content_digest('value', 'check'), 1500, 1500, '01author')`)
	exec(`INSERT INTO stamps (id, goal_id, verdict, actor, bound_digest, write_order, created_at) VALUES ('01stamp', '01goal', 'approved', '01reviewer', things_content_digest('value', 'check'), 1, 1600)`)
}

// seedThing inserts one thing directly, optionally tombstoned. deletedAt == 0
// leaves it live. updatedAt doubles as created_at; for a tombstone it is the
// deletion time so the row's effective LWW timestamp is the delete.
func seedThing(t *testing.T, d *db.DB, id string, updatedAt, deletedAt int64, actor string) {
	t.Helper()
	conn, err := d.Conn(context.Background())
	require.NoError(t, err)
	defer d.Put(conn)
	var dat, dby any
	if deletedAt > 0 {
		dat, dby = deletedAt, actor
	}
	require.NoError(t, sqlitex.ExecuteTransient(conn,
		"INSERT INTO things (id, title, body, status, created_at, updated_at, updated_by, deleted_at, deleted_by) VALUES (?, 'T', '', 'observed', ?, ?, ?, ?, ?)",
		&sqlitex.ExecOptions{Args: []any{id, updatedAt, updatedAt, actor, dat, dby}}))
}

// thingTombstoned reads a thing's deleted_at directly (bypassing read filters).
func thingTombstoned(t *testing.T, d *db.DB, id string) bool {
	t.Helper()
	conn, err := d.Conn(context.Background())
	require.NoError(t, err)
	defer d.Put(conn)
	var deleted bool
	require.NoError(t, db.QueryRow(conn, "SELECT deleted_at FROM things WHERE id = ?",
		func(stmt *sqlite.Stmt) error {
			deleted = stmt.ColumnType(0) != sqlite.TypeNull
			return nil
		}, id))
	return deleted
}

// snapshotOf exports `from` through the JSON Lines codec into a fresh on-disk DB and
// returns its path (closed, WAL flushed) — the shape db.Merge ATTACHes as a peer
// snapshot. This is the real pull path: codec out, codec in, then merge.
func snapshotOf(t *testing.T, from *db.DB) string {
	t.Helper()
	files, err := Export(context.Background(), from, nil)
	require.NoError(t, err)
	path := filepath.Join(t.TempDir(), "snapshot.db")
	snap, err := db.Open(path)
	require.NoError(t, err)
	require.NoError(t, Import(context.Background(), snap, files))
	require.NoError(t, snap.Close()) // flush WAL before Merge ATTACHes the file
	return path
}

// goalStale reads one goal's derived is_stale off a DB through the shared
// goals_current read path.
func goalStale(t *testing.T, d *db.DB, thingID, goalID string) bool {
	t.Helper()
	conn, err := d.Conn(context.Background())
	require.NoError(t, err)
	defer d.Put(conn)
	goals, err := db.GetGoals(conn, thingID)
	require.NoError(t, err)
	for _, g := range goals {
		if g.ID == goalID {
			return g.IsStale
		}
	}
	require.Failf(t, "goal not found", "goal %s not found on %s", goalID, thingID)
	return false
}

// mutate runs fn against a write connection from d.
func mutate(t *testing.T, d *db.DB, fn func(conn *sqlite.Conn)) {
	t.Helper()
	conn, err := d.Conn(context.Background())
	require.NoError(t, err)
	defer d.Put(conn)
	fn(conn)
}

// The staleness-through-sync regression, end to end through the codec: peer A
// approves a goal, edits its outcome past the approval, then syncs to peer B. The
// goal must read stale on BOTH peers after the merge — and stay stale after a
// round-trip back to A. The bug this replaces: the old stamp_bind_version trigger
// fired on merge/import, re-binding the remote stamp to the local goal's current
// text and silently un-staling it. bound_digest is a plain authored column now,
// so nothing recomputes it and the merge cannot heal the staleness away.
func TestRoundTripGoalStalenessSurvivesCrossPeerMergeAndRoundTrip(t *testing.T) {
	ctx := context.Background()
	peerA := openTestDB(t, "peerA.db")
	peerB := openTestDB(t, "peerB.db")

	// A authors a thing with one goal, then seeds B with it.
	var thingID, goalID string
	mutate(t, peerA, func(conn *sqlite.Conn) {
		th, err := db.CreateThing(conn, db.CreateParams{
			Title:  "cross-peer staleness",
			Status: db.StatusPlanned,
			Goals:  []db.GoalDeclaration{{Outcome: "v1 outcome", Verification: "check"}},
		})
		require.NoError(t, err)
		thingID, goalID = th.ID, th.Goals[0].ID
	})
	_, err := db.Merge(ctx, peerB, snapshotOf(t, peerA))
	require.NoError(t, err)

	// A approves the goal, then edits its outcome past the approval.
	mutate(t, peerA, func(conn *sqlite.Conn) {
		_, err := db.CreateStamp(conn, goalID, db.CreateStampParams{Verdict: db.VerdictApproved})
		require.NoError(t, err)
		_, _, err = db.UpdateThing(conn, thingID, db.UpdateParams{
			Goals: &[]db.GoalDeclaration{{ID: &goalID, Outcome: "v2 outcome — moved past the approval"}}})
		require.NoError(t, err)
	})
	require.True(t, goalStale(t, peerA, thingID, goalID), "stale on A before sync")

	// Sync A→B: B receives the edited goal and the approval stamp together.
	_, err = db.Merge(ctx, peerB, snapshotOf(t, peerA))
	require.NoError(t, err)
	assert.True(t, goalStale(t, peerB, thingID, goalID),
		"the approval reads stale on B after the merge — the remote stamp did not un-stale it")

	// Round-trip B→A: still stale on A, nothing healed it.
	_, err = db.Merge(ctx, peerA, snapshotOf(t, peerB))
	require.NoError(t, err)
	assert.True(t, goalStale(t, peerA, thingID, goalID), "still stale on A after the round-trip")
}

// The motivating bug, end to end through the codec: a deletion must propagate on
// pull, and a peer that still holds the thing live with an older timestamp must
// not resurrect a local delete.
func TestRoundTripThingDeletePropagatesAndDoesNotResurrect(t *testing.T) {
	ctx := context.Background()

	t.Run("delete propagates to a lagging peer", func(t *testing.T) {
		peer := openTestDB(t, "peer.db") // up to date: thing deleted at T=2000
		seedThing(t, peer, "01a", 2000, 2000, "01actor-peer")
		local := openTestDB(t, "local.db") // lagging: still holds it live at T=1000
		seedThing(t, local, "01a", 1000, 0, "01actor-local")

		_, err := db.Merge(ctx, local, snapshotOf(t, peer))
		require.NoError(t, err)
		assert.True(t, thingTombstoned(t, local, "01a"),
			"the pulled deletion must tombstone the local live copy")
	})

	t.Run("stale live peer does not resurrect a local delete", func(t *testing.T) {
		local := openTestDB(t, "local2.db") // deleted the thing at T=2000
		seedThing(t, local, "01a", 2000, 2000, "01actor-local")
		peer := openTestDB(t, "peer2.db") // lagging: still holds it live at T=1000
		seedThing(t, peer, "01a", 1000, 0, "01actor-peer")

		_, err := db.Merge(ctx, local, snapshotOf(t, peer))
		require.NoError(t, err)
		assert.True(t, thingTombstoned(t, local, "01a"),
			"a stale live peer must not undo the local delete")
	})
}

func TestCodecRoundTrip(t *testing.T) {
	src := openTestDB(t, "src.db")
	populate(t, src)

	files, err := Export(context.Background(), src, nil)
	require.NoError(t, err, "Export")

	dst := openTestDB(t, "dst.db")
	require.NoError(t, Import(context.Background(), dst, files), "Import")

	// Re-export from dst and compare bytes — round-trip must be stable.
	files2, err := Export(context.Background(), dst, nil)
	require.NoError(t, err, "Export dst")
	for _, p := range []struct {
		name string
		a, b []byte
	}{
		{"things", files.Things, files2.Things},
		{"properties", files.Properties, files2.Properties},
		{"edges", files.Edges, files2.Edges},
		{"comments", files.Comments, files2.Comments},
		{"facets", files.Facets, files2.Facets},
		{"goals", files.Goals, files2.Goals},
		{"stamps", files.Stamps, files2.Stamps},
	} {
		assert.True(t, bytes.Equal(p.a, p.b),
			"%s differs after round-trip:\n--- src\n%s\n--- dst\n%s", p.name, p.a, p.b)
	}

	// The comment survives the wire: the homed row carries thing_id + provenance,
	// the retracted row carries its deleted_at tombstone. Every comment homes on a
	// thing, so thing_id is always present.
	require.Contains(t, string(files.Comments), `"thing_id":"01a"`)
	require.Contains(t, string(files.Comments), `"body":"a homed note"`)
	require.Contains(t, string(files.Comments), `"deleted_at":"1970-01-01T00:00:04.000Z"`)
	for line := range bytes.SplitSeq(files.Comments, []byte{'\n'}) {
		if bytes.Contains(line, []byte(`"id":"01cmt-b"`)) {
			assert.Contains(t, string(line), `"thing_id":"01a"`, "a homed comment carries thing_id on the wire")
		}
	}

	// Session survives the wire on the comment that carries it.
	require.Contains(t, string(files.Comments), `"session":"deadbeef"`)
	require.Contains(t, string(files.Goals), `"id":"01goal"`)
	// The digest BLOBs ride the wire as lowercase-hex strings (32 hex chars = 16
	// bytes). The fresh approval binds the goal's own digest, so both match.
	wantDigest := hex.EncodeToString(db.ContentDigest("value", "check"))
	require.Contains(t, string(files.Goals), `"content_digest":"`+wantDigest+`"`)
	require.Contains(t, string(files.Stamps), `"goal_id":"01goal"`)
	require.Contains(t, string(files.Stamps), `"bound_digest":"`+wantDigest+`"`)
	require.Contains(t, string(files.Stamps), `"write_order":1`)
}

// TestCodecMetaVersionMatchesUserVersion proves meta.json's schema_version is
// the DB's live PRAGMA user_version, not a hard-coded constant or a stale
// meta-table row.
func TestCodecMetaVersionMatchesUserVersion(t *testing.T) {
	d := openTestDB(t, "m.db")
	populate(t, d)

	files, err := Export(context.Background(), d, nil)
	require.NoError(t, err)

	var meta Meta
	require.NoError(t, json.Unmarshal(files.Meta, &meta))

	conn, err := d.Conn(context.Background())
	require.NoError(t, err)
	defer d.Put(conn)
	want, err := db.DatabaseSchemaVersion(conn)
	require.NoError(t, err)

	assert.Equal(t, want, meta.SchemaVersion, "meta.json version must equal PRAGMA user_version")
	assert.Positive(t, meta.SchemaVersion, "a migrated DB reports a non-zero version")
}

func TestExportRefusesLocalDBNewerThanTarget(t *testing.T) {
	d := openTestDB(t, "newer.db")
	conn, err := d.Conn(context.Background())
	require.NoError(t, err)
	require.NoError(t, sqlitex.ExecuteTransient(conn, "PRAGMA user_version = 999;", nil))
	d.Put(conn)

	files, err := Export(context.Background(), d, nil)
	require.Error(t, err)
	assert.Nil(t, files)
	assert.Contains(t, err.Error(), "newer than target schema version")
}

func TestExportRefusesLocalDBBelowEarliestMigration(t *testing.T) {
	d, err := db.OpenAtVersion(filepath.Join(t.TempDir(), "empty.db"), 0)
	require.NoError(t, err)
	defer d.Close()

	files, err := Export(context.Background(), d, nil)
	require.Error(t, err)
	assert.Nil(t, files)
	assert.Contains(t, err.Error(), "older than earliest supported schema version")
}

// TestCodecEdgeCreatedAtRoundTripsRealTimestamp guards the edges.created_at fix:
// the column is INTEGER epoch-ms now, so a real recent timestamp survives
// export→import→export instead of being coerced to a 1970 garbage value the way
// the old TEXT column was.
func TestCodecEdgeCreatedAtRoundTripsRealTimestamp(t *testing.T) {
	const createdMs = int64(1781612580000) // a 2026 timestamp
	want := db.FormatMS(createdMs)
	require.Equal(t, "2026", want[:4], "fixture should be a 2026 timestamp")

	src := openTestDB(t, "src.db")
	conn, err := src.Conn(context.Background())
	require.NoError(t, err)
	exec := func(q string, args ...any) {
		t.Helper()
		require.NoError(t, sqlitex.ExecuteTransient(conn, q, &sqlitex.ExecOptions{Args: args}), "exec %q", q)
	}
	exec("INSERT INTO things (id, title, body, status, created_at, updated_at, updated_by) VALUES ('e1','A','','observed',1000,1500,'01actor-a')")
	exec("INSERT INTO things (id, title, body, status, created_at, updated_at, updated_by) VALUES ('e2','B','','observed',1000,1500,'01actor-a')")
	exec("INSERT INTO edges (source_id, target_id, type, created_at, created_by, updated_at, updated_by) VALUES ('e1','e2','blocks',?,'01actor-a',1500,'01actor-a')", createdMs)
	src.Put(conn)

	files, err := Export(context.Background(), src, nil)
	require.NoError(t, err, "Export")
	assert.Contains(t, string(files.Edges), `"created_at":"`+want+`"`,
		"real edge created_at must survive export; got:\n%s", files.Edges)

	dst := openTestDB(t, "dst.db")
	require.NoError(t, Import(context.Background(), dst, files), "Import")
	files2, err := Export(context.Background(), dst, nil)
	require.NoError(t, err, "Export dst")
	assert.True(t, bytes.Equal(files.Edges, files2.Edges), "edges must round-trip byte-identical")

	dconn, err := dst.Conn(context.Background())
	require.NoError(t, err)
	defer dst.Put(dconn)
	var gotMs int64
	require.NoError(t, sqlitex.ExecuteTransient(dconn,
		"SELECT created_at FROM edges WHERE source_id = 'e1'",
		&sqlitex.ExecOptions{ResultFunc: func(stmt *sqlite.Stmt) error {
			gotMs = stmt.ColumnInt64(0)
			return nil
		}}))
	assert.Equal(t, createdMs, gotMs, "imported edge created_at must equal the original ms")
}

func TestCodecDeterminism(t *testing.T) {
	a := openTestDB(t, "a.db")
	b := openTestDB(t, "b.db")
	populate(t, a)
	populate(t, b)

	fa, err := Export(context.Background(), a, nil)
	require.NoError(t, err)
	fb, err := Export(context.Background(), b, nil)
	require.NoError(t, err)
	assert.True(t, bytes.Equal(fa.Things, fb.Things),
		"things not byte-identical across DBs:\n%s\n%s", fa.Things, fb.Things)
	assert.True(t, bytes.Equal(fa.Properties, fb.Properties),
		"properties not byte-identical across DBs")
	assert.True(t, bytes.Equal(fa.Edges, fb.Edges),
		"edges not byte-identical across DBs")
}

func TestCodecOmitsNullKeys(t *testing.T) {
	d := openTestDB(t, "x.db")
	populate(t, d)

	files, err := Export(context.Background(), d, nil)
	require.NoError(t, err)
	// Live property (no deleted_at) must not emit "deleted_at" or "deleted_by" keys.
	assert.True(t, bytes.Contains(files.Properties, []byte(`"thing_id":"01a","key":"priority"`)),
		"priority property missing or wrong key order:\n%s", files.Properties)
	// Find the live priority row and ensure no deleted_* on it.
	for line := range bytes.SplitSeq(files.Properties, []byte{'\n'}) {
		if bytes.Contains(line, []byte(`"key":"priority"`)) {
			assert.False(t, bytes.Contains(line, []byte(`"deleted_at"`)) || bytes.Contains(line, []byte(`"deleted_by"`)),
				"live property has deleted_* keys: %s", line)
		}
	}
}

func TestCodecValueIsRawJSON(t *testing.T) {
	d := openTestDB(t, "y.db")
	populate(t, d)

	files, err := Export(context.Background(), d, nil)
	require.NoError(t, err)
	// `value` should be the unquoted raw JSON ("high"), not double-encoded.
	assert.Contains(t, string(files.Properties), `"value":"high"`,
		"expected raw value passthrough; got:\n%s", files.Properties)
	// integer values also pass through as numbers
	assert.Contains(t, string(files.Properties), `"value":1`,
		"expected numeric value 1; got:\n%s", files.Properties)
}

// TestCodecSubtypeRoundTrip exercises the nullable subtype column: a row
// without subtype omits the key on the wire; a row with subtype carries it
// through export → import → re-export.
func TestCodecSubtypeRoundTrip(t *testing.T) {
	src := openTestDB(t, "src.db")
	conn, err := src.Conn(context.Background())
	require.NoError(t, err, "Conn")
	exec := func(q string, args ...any) {
		t.Helper()
		err := sqlitex.ExecuteTransient(conn, q, &sqlitex.ExecOptions{Args: args})
		require.NoError(t, err, "exec %q", q)
	}
	exec("INSERT INTO things (id, title, body, status, subtype, created_at, updated_at, updated_by) VALUES ('01n', 'q?', '', 'observed', 'question', 1000, 1500, '01actor-a')")
	exec("INSERT INTO things (id, title, body, status, subtype, created_at, updated_at, updated_by) VALUES ('01t', 't',  '', 'observed', NULL,       1000, 1500, '01actor-a')")
	src.Put(conn)

	files, err := Export(context.Background(), src, nil)
	require.NoError(t, err, "Export")
	assert.Contains(t, string(files.Things), `"subtype":"question"`,
		"expected subtype on note row; got:\n%s", files.Things)
	// Task row has NULL subtype — key must be omitted.
	for line := range bytes.SplitSeq(files.Things, []byte{'\n'}) {
		if bytes.Contains(line, []byte(`"id":"01t"`)) {
			assert.NotContains(t, string(line), `"subtype"`, "task row should omit subtype key: %s", line)
		}
	}

	dst := openTestDB(t, "dst.db")
	require.NoError(t, Import(context.Background(), dst, files), "Import")
	dconn, err := dst.Conn(context.Background())
	require.NoError(t, err, "Conn")
	defer dst.Put(dconn)
	var got string
	err = sqlitex.ExecuteTransient(dconn,
		"SELECT subtype FROM things WHERE id = '01n'",
		&sqlitex.ExecOptions{ResultFunc: func(stmt *sqlite.Stmt) error {
			got = stmt.ColumnText(0)
			return nil
		}})
	require.NoError(t, err, "select")
	assert.Equal(t, "question", got, "post-import subtype")
}

// TestCodecScopesRoundTrip exercises the things.scopes raw-JSON column: a
// populated typed-id array must serialize as a raw JSON array on the wire (not
// a double-encoded quoted string) and survive export → import → re-export
// byte-stable. This is the exact failure rawJSONCols exists to prevent, so it
// must be tested against a NON-empty value (the default '[]' would pass either
// way).
func TestCodecScopesRoundTrip(t *testing.T) {
	src := openTestDB(t, "src.db")
	conn, err := src.Conn(context.Background())
	require.NoError(t, err, "Conn")
	exec := func(q string, args ...any) {
		t.Helper()
		err := sqlitex.ExecuteTransient(conn, q, &sqlitex.ExecOptions{Args: args})
		require.NoError(t, err, "exec %q", q)
	}
	exec(`INSERT INTO things (id, title, body, status, scopes, created_at, updated_at, updated_by) VALUES ('01s', 's', '', 'observed', '["git:github.com/acme/widgets","project:alpha"]', 1000, 1500, '01actor-a')`)
	src.Put(conn)

	files, err := Export(context.Background(), src, nil)
	require.NoError(t, err, "Export")
	// Raw JSON array on the wire — not a quoted string like "scopes":"[...]".
	assert.Contains(t, string(files.Things), `"scopes":["git:github.com/acme/widgets","project:alpha"]`,
		"expected raw scopes array; got:\n%s", files.Things)
	assert.NotContains(t, string(files.Things), `"scopes":"[`,
		"scopes must not be double-encoded as a quoted string: %s", files.Things)

	dst := openTestDB(t, "dst.db")
	require.NoError(t, Import(context.Background(), dst, files), "Import")
	dconn, err := dst.Conn(context.Background())
	require.NoError(t, err, "Conn")
	defer dst.Put(dconn)
	var got string
	err = sqlitex.ExecuteTransient(dconn,
		"SELECT scopes FROM things WHERE id = '01s'",
		&sqlitex.ExecOptions{ResultFunc: func(stmt *sqlite.Stmt) error {
			got = stmt.ColumnText(0)
			return nil
		}})
	require.NoError(t, err, "select")
	assert.Equal(t, `["git:github.com/acme/widgets","project:alpha"]`, got, "post-import scopes preserved as typed ids")
}

// TestCodecPriorityRoundTrip proves the priority column travels as a bare JSON
// number (not a quoted string, the default-path treatment) and survives
// export → import → re-export with both signs intact.
func TestCodecPriorityRoundTrip(t *testing.T) {
	src := openTestDB(t, "src.db")
	conn, err := src.Conn(context.Background())
	require.NoError(t, err, "Conn")
	exec := func(q string, args ...any) {
		t.Helper()
		err := sqlitex.ExecuteTransient(conn, q, &sqlitex.ExecOptions{Args: args})
		require.NoError(t, err, "exec %q", q)
	}
	exec("INSERT INTO things (id, title, body, status, created_at, updated_at, updated_by, priority) VALUES ('01p', 'p', '', 'observed', 1000, 1500, '01actor-a', -1)")
	exec("INSERT INTO things (id, title, body, status, created_at, updated_at, updated_by, priority) VALUES ('01q', 'q', '', 'observed', 1000, 1500, '01actor-a', 1)")
	src.Put(conn)

	files, err := Export(context.Background(), src, nil)
	require.NoError(t, err, "Export")
	// Numeric on the wire, not a quoted "-1"/"1".
	assert.Contains(t, string(files.Things), `"priority":-1`,
		"priority -1 must emit as a bare number; got:\n%s", files.Things)
	assert.Contains(t, string(files.Things), `"priority":1`,
		"priority 1 must emit as a bare number; got:\n%s", files.Things)
	assert.NotContains(t, string(files.Things), `"priority":"-1"`,
		"priority must not be quoted; got:\n%s", files.Things)

	dst := openTestDB(t, "dst.db")
	require.NoError(t, Import(context.Background(), dst, files), "Import")
	dconn, err := dst.Conn(context.Background())
	require.NoError(t, err, "Conn")
	defer dst.Put(dconn)
	got := map[string]int64{}
	require.NoError(t, sqlitex.ExecuteTransient(dconn,
		"SELECT id, priority FROM things WHERE id IN ('01p','01q')",
		&sqlitex.ExecOptions{ResultFunc: func(stmt *sqlite.Stmt) error {
			got[stmt.ColumnText(0)] = stmt.ColumnInt64(1)
			return nil
		}}))
	assert.Equal(t, int64(-1), got["01p"], "post-import priority -1")
	assert.Equal(t, int64(1), got["01q"], "post-import priority 1")
}

// TestCodecIdentityColumnsRoundTrip proves the per-write identity twins
// (created_by/host/session and updated_host/session) survive export → import →
// re-export. host/session are omitEmpty TEXT columns, so a populated value must
// round-trip and an empty one re-defaults to ” on import without error.
// Regression guard against the silent column-drop class (958c4) for the new
// identity columns.
func TestCodecIdentityColumnsRoundTrip(t *testing.T) {
	src := openTestDB(t, "src.db")
	conn, err := src.Conn(context.Background())
	require.NoError(t, err, "Conn")
	exec := func(q string, args ...any) {
		t.Helper()
		require.NoError(t, sqlitex.ExecuteTransient(conn, q, &sqlitex.ExecOptions{Args: args}), "exec %q", q)
	}
	// Agent-shaped row (all six populated) and a human-shaped row (host set,
	// session empty).
	exec("INSERT INTO things (id, title, body, status, created_at, updated_at, updated_by, created_by, created_host, updated_host, created_session, updated_session) " +
		"VALUES ('01a', 'agent', '', 'observed', 1000, 1500, 'claude-code/2.1', 'claude-code/2.1', 'lab', 'lab', 'abcd1234', 'abcd1234')")
	exec("INSERT INTO things (id, title, body, status, created_at, updated_at, updated_by, created_by, created_host, updated_host, created_session, updated_session) " +
		"VALUES ('01b', 'human', '', 'observed', 1000, 1500, 'md', 'md', 'desktop', 'desktop', '', '')")
	src.Put(conn)

	files, err := Export(context.Background(), src, nil)
	require.NoError(t, err, "Export")
	// Empty session columns are omitted from the wire (omitEmptyCols).
	assert.NotContains(t, string(files.Things), `"created_session":""`,
		"empty session must be omitted, not emitted as empty string; got:\n%s", files.Things)

	dst := openTestDB(t, "dst.db")
	require.NoError(t, Import(context.Background(), dst, files), "Import")
	dconn, err := dst.Conn(context.Background())
	require.NoError(t, err, "Conn")
	defer dst.Put(dconn)

	type idcols struct{ cby, chost, uhost, csess, usess string }
	got := map[string]idcols{}
	require.NoError(t, sqlitex.ExecuteTransient(dconn,
		"SELECT id, created_by, created_host, updated_host, created_session, updated_session FROM things WHERE id IN ('01a','01b')",
		&sqlitex.ExecOptions{ResultFunc: func(stmt *sqlite.Stmt) error {
			got[stmt.ColumnText(0)] = idcols{stmt.ColumnText(1), stmt.ColumnText(2), stmt.ColumnText(3), stmt.ColumnText(4), stmt.ColumnText(5)}
			return nil
		}}))
	assert.Equal(t, idcols{"claude-code/2.1", "lab", "lab", "abcd1234", "abcd1234"}, got["01a"], "agent row identity columns")
	assert.Equal(t, idcols{"md", "desktop", "desktop", "", ""}, got["01b"], "human row: host set, session empty re-defaulted")
}

// TestCodecForwardCompatOldSchemaImport proves an old-schema peer (lacking the
// identity columns) can import a new-schema row without error or data loss on the
// columns it does understand. applyRow binds only columns the importing DB's
// schema has, so the unknown identity columns are silently ignored — the cutover
// is safe to land on one machine first. Simulates the old peer by dropping the
// five new columns from the destination after migration.
func TestCodecForwardCompatOldSchemaImport(t *testing.T) {
	src := openTestDB(t, "src.db")
	sconn, err := src.Conn(context.Background())
	require.NoError(t, err, "Conn")
	require.NoError(t, sqlitex.ExecuteTransient(sconn,
		"INSERT INTO things (id, title, body, status, created_at, updated_at, updated_by, created_by, created_host, updated_host, created_session, updated_session) "+
			"VALUES ('01a', 'new-schema', '', 'observed', 1000, 1500, 'md', 'md', 'lab', 'lab', 'abcd1234', 'abcd1234')",
		nil), "insert new-schema thing")
	src.Put(sconn)

	files, err := Export(context.Background(), src, nil)
	require.NoError(t, err, "Export")

	// Old-schema destination: drop the five identity columns to mimic a peer that
	// hasn't run 012_identity_columns.sql.
	dst := openTestDB(t, "dst.db")
	dconn, err := dst.Conn(context.Background())
	require.NoError(t, err, "Conn")
	for _, col := range []string{"created_by", "created_host", "updated_host", "created_session", "updated_session"} {
		require.NoError(t, sqlitex.ExecuteTransient(dconn,
			"ALTER TABLE things DROP COLUMN "+col, nil), "drop %s", col)
	}

	// Import must not error despite the wire row carrying columns the schema lacks.
	require.NoError(t, Import(context.Background(), dst, files), "Import into old schema")

	var title, updatedBy string
	require.NoError(t, sqlitex.ExecuteTransient(dconn,
		"SELECT title, updated_by FROM things WHERE id = '01a'",
		&sqlitex.ExecOptions{ResultFunc: func(stmt *sqlite.Stmt) error {
			title = stmt.ColumnText(0)
			updatedBy = stmt.ColumnText(1)
			return nil
		}}), "read imported row")
	dst.Put(dconn)
	assert.Equal(t, "new-schema", title, "understood columns survive")
	assert.Equal(t, "md", updatedBy, "updated_by survives the forward-compat import")
}
