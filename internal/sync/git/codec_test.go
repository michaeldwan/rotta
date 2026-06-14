package git

import (
	"bytes"
	"context"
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
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	t.Cleanup(func() { d.Close() })
	return d
}

// populate inserts a deterministic fixture used by both the golden and round-trip tests.
func populate(t *testing.T, d *db.DB) {
	t.Helper()
	conn, err := d.Conn(context.Background())
	if err != nil {
		t.Fatalf("Conn: %v", err)
	}
	defer d.Put(conn)

	exec := func(q string, args ...any) {
		t.Helper()
		if err := sqlitex.ExecuteTransient(conn, q, &sqlitex.ExecOptions{Args: args}); err != nil {
			t.Fatalf("exec %q: %v", q, err)
		}
	}
	// Two things, one with a tombstoned property, one with a live edge.
	exec("INSERT INTO things (id, title, body, status, created_at, updated_at, updated_by) VALUES (?, 'Alpha', '', 'observed', 1000, 1500, '01actor-a')", "01a")
	exec("INSERT INTO things (id, title, body, status, created_at, updated_at, updated_by) VALUES (?, 'Beta',  '', 'observed', 1000, 1500, '01actor-a')", "01b")
	exec(`INSERT INTO properties (thing_id, key, value, updated_at, updated_by, deleted_at, deleted_by) VALUES (?, 'priority', '"high"', 1500, '01actor-a', NULL, NULL)`, "01a")
	exec(`INSERT INTO properties (thing_id, key, value, updated_at, updated_by, deleted_at, deleted_by) VALUES (?, 'seq',      '1',       1500, '01actor-a', 2000, '01actor-b')`, "01b")
	exec("INSERT INTO edges (source_id, target_id, type, reason, created_at, created_by, updated_at, updated_by, deleted_at, deleted_by) VALUES (?, ?, 'blocks', NULL, 1500, '01actor-a', 1500, '01actor-a', NULL, NULL)", "01a", "01b")
	// One thing-subject change and one edge-subject change, to exercise both
	// CHECK branches in the wire format.
	exec(`INSERT INTO changes (id, subject_kind, thing_id, actor, session, op, diff, message, context, created_at) VALUES ('01chg-a', 'thing', '01a', '01actor-a', 'deadbeef', 'create', '{"fields":{"title":{"old":null,"new":"Alpha"}}}', '', '{}', 1500)`)
	exec(`INSERT INTO changes (id, subject_kind, edge_source_id, edge_target_id, edge_type, actor, op, diff, message, context, created_at) VALUES ('01chg-b', 'edge', '01a', '01b', 'blocks', '01actor-a', 'link', '{}', 'because reasons', '{}', 1500)`)
	// Override one default facet to a non-default shape, plus tombstone another.
	exec(`UPDATE facets SET updated_at = 2000, updated_by = '01actor-a' WHERE key = 'area'`)
	exec(`UPDATE facets SET deleted_at = 3000, deleted_by = '01actor-a', updated_at = 3000, updated_by = '01actor-a' WHERE key = 'priority'`)
	// One live comment homed on 01a (with provenance), one floating + retracted —
	// exercising thing_id NULL and the deleted_at tombstone on the wire.
	exec(`INSERT INTO comments (id, thing_id, title, body, scope, created_at, created_by, session, updated_at, updated_by, deleted_at) VALUES ('01cmt-a', '01a', '', 'a homed note', '["github.com/acme/widgets"]', 1500, '01author', 'deadbeef', 1500, '01author', NULL)`)
	exec(`INSERT INTO comments (id, thing_id, title, body, scope, created_at, created_by, session, updated_at, updated_by, deleted_at) VALUES ('01cmt-b', NULL, '', 'a retracted floating note', '[]', 1500, '01author', '', 1500, '01author', 4000)`)
}

func TestCodecRoundTrip(t *testing.T) {
	src := openTestDB(t, "src.db")
	populate(t, src)

	files, err := Export(context.Background(), src, "01actor-a", "2026-05-15T20:00:00.000Z")
	if err != nil {
		t.Fatalf("Export: %v", err)
	}

	dst := openTestDB(t, "dst.db")
	if err := Import(context.Background(), dst, files); err != nil {
		t.Fatalf("Import: %v", err)
	}

	// Re-export from dst and compare bytes — round-trip must be stable.
	files2, err := Export(context.Background(), dst, "01actor-a", "2026-05-15T20:00:00.000Z")
	if err != nil {
		t.Fatalf("Export dst: %v", err)
	}
	for _, p := range []struct {
		name string
		a, b []byte
	}{
		{"things", files.Things, files2.Things},
		{"properties", files.Properties, files2.Properties},
		{"edges", files.Edges, files2.Edges},
		{"comments", files.Comments, files2.Comments},
		{"changes", files.Changes, files2.Changes},
		{"facets", files.Facets, files2.Facets},
	} {
		if !bytes.Equal(p.a, p.b) {
			t.Errorf("%s differs after round-trip:\n--- src\n%s\n--- dst\n%s", p.name, p.a, p.b)
		}
	}

	// The comment survives the wire: homed row carries thing_id + provenance, the
	// floating retracted row omits thing_id and carries its deleted_at tombstone.
	require.Contains(t, string(files.Comments), `"thing_id":"01a"`)
	require.Contains(t, string(files.Comments), `"body":"a homed note"`)
	require.Contains(t, string(files.Comments), `"deleted_at":"1970-01-01T00:00:04.000Z"`)
	for _, line := range bytes.Split(files.Comments, []byte{'\n'}) {
		if bytes.Contains(line, []byte(`"id":"01cmt-b"`)) {
			assert.NotContains(t, string(line), `"thing_id"`, "a floating comment omits thing_id on the wire")
		}
	}

	// Session survives the wire: the seeded thing-change carries it, the
	// edge-change (no session) does not leak an empty key.
	require.Contains(t, string(files.Changes), `"session":"deadbeef"`)
	assert.Equal(t, 1, bytes.Count(files.Changes, []byte(`"session"`)),
		"only the session-bearing change should carry the key")
}

func TestCodecDeterminism(t *testing.T) {
	a := openTestDB(t, "a.db")
	b := openTestDB(t, "b.db")
	populate(t, a)
	populate(t, b)

	fa, err := Export(context.Background(), a, "01actor-a", "2026-05-15T20:00:00.000Z")
	if err != nil {
		t.Fatal(err)
	}
	fb, err := Export(context.Background(), b, "01actor-a", "2026-05-15T20:00:00.000Z")
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(fa.Things, fb.Things) {
		t.Errorf("things not byte-identical across DBs:\n%s\n%s", fa.Things, fb.Things)
	}
	if !bytes.Equal(fa.Properties, fb.Properties) {
		t.Errorf("properties not byte-identical across DBs")
	}
	if !bytes.Equal(fa.Edges, fb.Edges) {
		t.Errorf("edges not byte-identical across DBs")
	}
}

func TestCodecOmitsNullKeys(t *testing.T) {
	d := openTestDB(t, "x.db")
	populate(t, d)

	files, err := Export(context.Background(), d, "01actor-a", "2026-05-15T20:00:00.000Z")
	if err != nil {
		t.Fatal(err)
	}
	// Live property (no deleted_at) must not emit "deleted_at" or "deleted_by" keys.
	if bytes.Contains(files.Properties, []byte(`"thing_id":"01a","key":"priority"`)) == false {
		t.Errorf("priority property missing or wrong key order:\n%s", files.Properties)
	}
	// Find the live priority row and ensure no deleted_* on it.
	for _, line := range bytes.Split(files.Properties, []byte{'\n'}) {
		if bytes.Contains(line, []byte(`"key":"priority"`)) {
			if bytes.Contains(line, []byte(`"deleted_at"`)) || bytes.Contains(line, []byte(`"deleted_by"`)) {
				t.Errorf("live property has deleted_* keys: %s", line)
			}
		}
	}
}

func TestCodecValueIsRawJSON(t *testing.T) {
	d := openTestDB(t, "y.db")
	populate(t, d)

	files, err := Export(context.Background(), d, "01actor-a", "2026-05-15T20:00:00.000Z")
	if err != nil {
		t.Fatal(err)
	}
	// `value` should be the unquoted raw JSON ("high"), not double-encoded.
	if !bytes.Contains(files.Properties, []byte(`"value":"high"`)) {
		t.Errorf("expected raw value passthrough; got:\n%s", files.Properties)
	}
	// integer values also pass through as numbers
	if !bytes.Contains(files.Properties, []byte(`"value":1`)) {
		t.Errorf("expected numeric value 1; got:\n%s", files.Properties)
	}
}

// TestCodecSubtypeRoundTrip exercises the nullable subtype column: a row
// without subtype omits the key on the wire; a row with subtype carries it
// through export → import → re-export.
func TestCodecSubtypeRoundTrip(t *testing.T) {
	src := openTestDB(t, "src.db")
	conn, err := src.Conn(context.Background())
	if err != nil {
		t.Fatalf("Conn: %v", err)
	}
	exec := func(q string, args ...any) {
		t.Helper()
		if err := sqlitex.ExecuteTransient(conn, q, &sqlitex.ExecOptions{Args: args}); err != nil {
			t.Fatalf("exec %q: %v", q, err)
		}
	}
	exec("INSERT INTO things (id, title, body, status, type, subtype, created_at, updated_at, updated_by) VALUES ('01n', 'q?', '', 'observed', 'note', 'question', 1000, 1500, '01actor-a')")
	exec("INSERT INTO things (id, title, body, status, type, subtype, created_at, updated_at, updated_by) VALUES ('01t', 't',  '', 'observed', 'task', NULL,       1000, 1500, '01actor-a')")
	src.Put(conn)

	files, err := Export(context.Background(), src, "01actor-a", "2026-05-15T20:00:00.000Z")
	if err != nil {
		t.Fatalf("Export: %v", err)
	}
	if !bytes.Contains(files.Things, []byte(`"subtype":"question"`)) {
		t.Errorf("expected subtype on note row; got:\n%s", files.Things)
	}
	// Task row has NULL subtype — key must be omitted.
	for _, line := range bytes.Split(files.Things, []byte{'\n'}) {
		if bytes.Contains(line, []byte(`"id":"01t"`)) && bytes.Contains(line, []byte(`"subtype"`)) {
			t.Errorf("task row should omit subtype key: %s", line)
		}
	}

	dst := openTestDB(t, "dst.db")
	if err := Import(context.Background(), dst, files); err != nil {
		t.Fatalf("Import: %v", err)
	}
	dconn, err := dst.Conn(context.Background())
	if err != nil {
		t.Fatalf("Conn: %v", err)
	}
	defer dst.Put(dconn)
	var got string
	err = sqlitex.ExecuteTransient(dconn,
		"SELECT subtype FROM things WHERE id = '01n'",
		&sqlitex.ExecOptions{ResultFunc: func(stmt *sqlite.Stmt) error {
			got = stmt.ColumnText(0)
			return nil
		}})
	if err != nil {
		t.Fatalf("select: %v", err)
	}
	if got != "question" {
		t.Errorf("post-import subtype = %q, want question", got)
	}
}

// TestCodecOutcomeConditionsRoundTrip exercises the nullable outcome/conditions
// columns: a row with them carries both keys through export → import; a row
// without them omits the keys on the wire and reads back as NULL.
func TestCodecOutcomeConditionsRoundTrip(t *testing.T) {
	src := openTestDB(t, "src.db")
	conn, err := src.Conn(context.Background())
	if err != nil {
		t.Fatalf("Conn: %v", err)
	}
	exec := func(q string, args ...any) {
		t.Helper()
		if err := sqlitex.ExecuteTransient(conn, q, &sqlitex.ExecOptions{Args: args}); err != nil {
			t.Fatalf("exec %q: %v", q, err)
		}
	}
	exec("INSERT INTO things (id, title, body, status, type, created_at, updated_at, updated_by, outcome, conditions) VALUES ('01a', 'a', '', 'planned', 'task', 1000, 1500, '01actor-a', 'tests pass', 'no regressions')")
	exec("INSERT INTO things (id, title, body, status, type, created_at, updated_at, updated_by) VALUES ('01b', 'b', '', 'observed', 'task', 1000, 1500, '01actor-a')")
	src.Put(conn)

	files, err := Export(context.Background(), src, "01actor-a", "2026-05-15T20:00:00.000Z")
	if err != nil {
		t.Fatalf("Export: %v", err)
	}
	if !bytes.Contains(files.Things, []byte(`"outcome":"tests pass"`)) {
		t.Errorf("expected outcome on row 01a; got:\n%s", files.Things)
	}
	if !bytes.Contains(files.Things, []byte(`"conditions":"no regressions"`)) {
		t.Errorf("expected conditions on row 01a; got:\n%s", files.Things)
	}
	// Row 01b has NULL outcome/conditions — keys must be omitted.
	for _, line := range bytes.Split(files.Things, []byte{'\n'}) {
		if bytes.Contains(line, []byte(`"id":"01b"`)) &&
			(bytes.Contains(line, []byte(`"outcome"`)) || bytes.Contains(line, []byte(`"conditions"`))) {
			t.Errorf("bare row should omit outcome/conditions keys: %s", line)
		}
	}

	dst := openTestDB(t, "dst.db")
	if err := Import(context.Background(), dst, files); err != nil {
		t.Fatalf("Import: %v", err)
	}
	dconn, err := dst.Conn(context.Background())
	if err != nil {
		t.Fatalf("Conn: %v", err)
	}
	defer dst.Put(dconn)
	var outcome, conditions string
	err = sqlitex.ExecuteTransient(dconn,
		"SELECT COALESCE(outcome,''), COALESCE(conditions,'') FROM things WHERE id = '01a'",
		&sqlitex.ExecOptions{ResultFunc: func(stmt *sqlite.Stmt) error {
			outcome = stmt.ColumnText(0)
			conditions = stmt.ColumnText(1)
			return nil
		}})
	if err != nil {
		t.Fatalf("select: %v", err)
	}
	if outcome != "tests pass" || conditions != "no regressions" {
		t.Errorf("post-import outcome/conditions = %q/%q, want tests pass/no regressions", outcome, conditions)
	}
}
