package git

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"zombiezen.com/go/sqlite/sqlitex"

	"github.com/michaeldwan/things/internal/db"
)

// ndjsonField collects the value of one field across every NDJSON line.
func ndjsonField(t *testing.T, raw []byte, field string) []string {
	t.Helper()
	var out []string
	sc := bufio.NewScanner(bytes.NewReader(raw))
	for sc.Scan() {
		line := bytes.TrimSpace(sc.Bytes())
		if len(line) == 0 {
			continue
		}
		var row map[string]json.RawMessage
		require.NoError(t, json.Unmarshal(line, &row), "unmarshal %q", line)
		v, ok := row[field]
		require.True(t, ok, "field %q missing in %q", field, line)
		var s string
		require.NoError(t, json.Unmarshal(v, &s))
		out = append(out, s)
	}
	return out
}

func ndjsonLineCount(raw []byte) int {
	n := 0
	sc := bufio.NewScanner(bytes.NewReader(raw))
	for sc.Scan() {
		if len(bytes.TrimSpace(sc.Bytes())) > 0 {
			n++
		}
	}
	return n
}

// populateScoped seeds a fixture spanning two scopes plus an unscoped thing,
// with properties, comments, and edges arranged to exercise every inclusion
// rule of a filtered export.
func populateScoped(t *testing.T, d *db.DB) {
	t.Helper()
	conn, err := d.Conn(context.Background())
	require.NoError(t, err, "Conn")
	defer d.Put(conn)

	exec := func(q string, args ...any) {
		t.Helper()
		require.NoError(t, sqlitex.ExecuteTransient(conn, q, &sqlitex.ExecOptions{Args: args}), "exec %q", q)
	}

	mk := func(id, scopes string, deletedAt int64) {
		var dat, dby any
		if deletedAt > 0 {
			dat, dby = deletedAt, "01actor-a"
		}
		exec(`INSERT INTO things (id, title, body, status, type, scopes, created_at, updated_at, updated_by, deleted_at, deleted_by)
			VALUES (?, 'T', '', 'observed', 'work', ?, 1000, 1500, '01actor-a', ?, ?)`, id, scopes, dat, dby)
	}

	// in1, in2 match the filter (in2 tombstoned). out1 is a different scope;
	// none holds the filter scope.
	mk("in1", `["git:proj/a"]`, 0)
	mk("in2", `["git:proj/a","git:proj/c"]`, 4000) // tombstoned, still in scope
	mk("out1", `["git:proj/b"]`, 0)
	mk("none", `[]`, 0)

	// Properties on an in-scope and an out-of-scope thing.
	exec(`INSERT INTO properties (thing_id, key, value, updated_at, updated_by) VALUES ('in1', 'priority', '"high"', 1500, '01actor-a')`)
	exec(`INSERT INTO properties (thing_id, key, value, updated_at, updated_by) VALUES ('out1', 'priority', '"low"', 1500, '01actor-a')`)

	// Comments homed on an in-scope and an out-of-scope thing.
	exec(`INSERT INTO comments (id, thing_id, title, body, created_at, created_by, updated_at, updated_by) VALUES ('01cmt-in', 'in1', '', 'kept', 1500, '01author', 1500, '01author')`)
	exec(`INSERT INTO comments (id, thing_id, title, body, created_at, created_by, updated_at, updated_by) VALUES ('01cmt-out', 'out1', '', 'dropped', 1500, '01author', 1500, '01author')`)

	// Edges: both-in (kept), cross-boundary (dropped), both-out (dropped).
	exec(`INSERT INTO edges (source_id, target_id, type, created_at, created_by, updated_at, updated_by) VALUES ('in1', 'in2', 'blocks', 1500, '01actor-a', 1500, '01actor-a')`)
	exec(`INSERT INTO edges (source_id, target_id, type, created_at, created_by, updated_at, updated_by) VALUES ('in1', 'out1', 'blocks', 1500, '01actor-a', 1500, '01actor-a')`)
	exec(`INSERT INTO edges (source_id, target_id, type, created_at, created_by, updated_at, updated_by) VALUES ('out1', 'none', 'blocks', 1500, '01actor-a', 1500, '01actor-a')`)

	// A non-default facet, so an unfiltered export carries facet rows.
	exec(`UPDATE facets SET updated_at = 2000, updated_by = '01actor-a' WHERE key = 'area'`)
}

func TestExportFiltered(t *testing.T) {
	d := openTestDB(t, "filtered.db")
	populateScoped(t, d)

	files, err := Export(context.Background(), d, &ExportOptions{Scopes: []string{"git:proj/a"}})
	require.NoError(t, err)

	// Things: in1 and the tombstoned in2; out1 and none excluded.
	assert.ElementsMatch(t, []string{"in1", "in2"}, ndjsonField(t, files.Things, "id"),
		"filtered things: in-scope only, including tombstoned in2")

	// Properties and comments follow the matched set by thing_id.
	assert.ElementsMatch(t, []string{"in1"}, ndjsonField(t, files.Properties, "thing_id"))
	assert.ElementsMatch(t, []string{"01cmt-in"}, ndjsonField(t, files.Comments, "id"),
		"out-of-scope comment dropped (also covers floating: no matched thing)")

	// Edges: only the both-ends-in edge survives.
	assert.Equal(t, 1, ndjsonLineCount(files.Edges), "cross-boundary and both-out edges dropped")
	assert.ElementsMatch(t, []string{"in1"}, ndjsonField(t, files.Edges, "source_id"))
	assert.ElementsMatch(t, []string{"in2"}, ndjsonField(t, files.Edges, "target_id"))

	// Facets excluded entirely from a filtered export.
	assert.Empty(t, files.Facets, "facets excluded from filtered export")

	// Meta is still stamped — Push needs the schema version on every push.
	assert.NotEmpty(t, files.Meta)
}

// TestExportFilteredWildcard drives a `*` filter through createMatchedThings:
// `git:proj/*` is segment-bounded, so it matches every proj/<seg> scope (in1,
// in2, out1) but never the unscoped `none`.
func TestExportFilteredWildcard(t *testing.T) {
	d := openTestDB(t, "filtered-wildcard.db")
	populateScoped(t, d)

	files, err := Export(context.Background(), d, &ExportOptions{Scopes: []string{"git:proj/*"}})
	require.NoError(t, err)

	assert.ElementsMatch(t, []string{"in1", "in2", "out1"}, ndjsonField(t, files.Things, "id"),
		"wildcard matches every proj/<segment> scope, excludes the unscoped thing")
}

// TestExportNilOptsUnfiltered pins that nil opts is byte-identical to the
// pre-filter behavior: every row of every table, facets included.
func TestExportNilOptsUnfiltered(t *testing.T) {
	d := openTestDB(t, "unfiltered.db")
	populateScoped(t, d)

	files, err := Export(context.Background(), d, nil)
	require.NoError(t, err)

	assert.ElementsMatch(t, []string{"in1", "in2", "out1", "none"}, ndjsonField(t, files.Things, "id"))
	assert.Equal(t, 3, ndjsonLineCount(files.Edges), "all edges present when unfiltered")
	assert.NotEmpty(t, files.Facets, "facets present in unfiltered export")

	// An empty Scopes slice is also unfiltered.
	files2, err := Export(context.Background(), d, &ExportOptions{Scopes: nil})
	require.NoError(t, err)
	assert.Equal(t, string(files.Things), string(files2.Things), "empty Scopes == nil opts")
	assert.Equal(t, string(files.Facets), string(files2.Facets))
}
