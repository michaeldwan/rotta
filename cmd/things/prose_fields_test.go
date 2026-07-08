package main

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"

	"github.com/michaeldwan/things/internal/db"
	"github.com/michaeldwan/things/internal/thingserr"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"zombiezen.com/go/sqlite"
)

func testConn(t *testing.T) *sqlite.Conn {
	t.Helper()
	database, err := db.Open(filepath.Join(t.TempDir(), "things.db"))
	require.NoError(t, err)
	conn, err := database.Conn(context.Background())
	require.NoError(t, err)
	t.Cleanup(func() {
		database.Put(conn)
		require.NoError(t, database.Close())
	})
	return conn
}

func TestProseFileRefsCreateAndUpdateStoredContents(t *testing.T) {
	conn := testConn(t)
	dir := t.TempDir()
	bodyPath := writeTestFile(t, dir, "body.md", "body line 1\nbody line 2\n")
	outcomePath := writeTestFile(t, dir, "outcome.md", "outcome line\n")
	conditionsPath := writeTestFile(t, dir, "conditions.md", "condition A\ncondition B\n")

	var create db.CreateParams
	require.NoError(t, strictDecode([]byte(`{"title":"from files","body":{"@file":"`+bodyPath+`"},"outcome":{"@file":"`+outcomePath+`"},"conditions":{"@file":"`+conditionsPath+`"}}`), &create))
	require.NoError(t, db.ResolveCreateProse(&create))
	created, err := db.CreateThing(conn, create)
	require.NoError(t, err)
	assert.Equal(t, "body line 1\nbody line 2\n", created.Body)
	assert.Equal(t, "outcome line\n", created.Outcome)
	assert.Equal(t, "condition A\ncondition B\n", created.Conditions)

	updateBodyPath := writeTestFile(t, dir, "update-body.md", "updated body\nwith two lines\n")
	updateOutcomePath := writeTestFile(t, dir, "update-outcome.md", "updated outcome\n")
	updateConditionsPath := writeTestFile(t, dir, "update-conditions.md", "updated conditions\n")
	var update updateLine
	require.NoError(t, strictDecode([]byte(`{"body":{"@file":"`+updateBodyPath+`"},"outcome":{"@file":"`+updateOutcomePath+`"},"conditions":{"@file":"`+updateConditionsPath+`"}}`), &update))
	require.NoError(t, db.ResolveUpdateProse(&update.UpdateParams))
	updated, _, err := db.UpdateThing(conn, created.ID, update.UpdateParams)
	require.NoError(t, err)
	assert.Equal(t, "updated body\nwith two lines\n", updated.Body)
	assert.Equal(t, "updated outcome\n", updated.Outcome)
	assert.Equal(t, "updated conditions\n", updated.Conditions)
}

func TestProseFileRefCommentBodyStoredContents(t *testing.T) {
	conn := testConn(t)
	thing, err := db.CreateThing(conn, db.CreateParams{Title: "comment target"})
	require.NoError(t, err)
	bodyPath := writeTestFile(t, t.TempDir(), "comment.md", "comment body\nwith raw lines\n")

	var line commentLine
	require.NoError(t, strictDecode([]byte(`{"body":{"@file":"`+bodyPath+`"}}`), &line))
	require.NoError(t, db.ResolveProse("body", &line.Body))
	comment, err := db.CreateComment(conn, db.CreateCommentParams{Body: line.Body.Literal()}, []string{thing.ID})
	require.NoError(t, err)
	assert.Equal(t, "comment body\nwith raw lines\n", comment.Body)
}

// File contents are stored byte-for-byte. The interesting case is an embedded
// NUL: prove it survives both the resolve pass and a real SQLite TEXT
// round-trip, not just the in-memory struct CreateThing/UpdateThing returns.
func TestProseFileRefRawContentRoundTripsThroughDB(t *testing.T) {
	conn := testConn(t)
	dir := t.TempDir()
	const content = "raw\x00bytes\nand more\n"
	bodyPath := writeTestFile(t, dir, "body", content)

	var create db.CreateParams
	require.NoError(t, strictDecode([]byte(`{"title":"x","body":{"@file":"`+bodyPath+`"}}`), &create))
	require.NoError(t, db.ResolveCreateProse(&create))
	created, err := db.CreateThing(conn, create)
	require.NoError(t, err)
	gotCreated, err := db.GetThing(conn, created.ID)
	require.NoError(t, err)
	assert.Equal(t, content, gotCreated.Body, "create read-back")

	const updated = "second\x00pass\n"
	updatePath := writeTestFile(t, dir, "update", updated)
	var update updateLine
	require.NoError(t, strictDecode([]byte(`{"body":{"@file":"`+updatePath+`"}}`), &update))
	require.NoError(t, db.ResolveUpdateProse(&update.UpdateParams))
	_, _, err = db.UpdateThing(conn, created.ID, update.UpdateParams)
	require.NoError(t, err)
	gotUpdated, err := db.GetThing(conn, created.ID)
	require.NoError(t, err)
	assert.Equal(t, updated, gotUpdated.Body, "update read-back")
}

func TestProseFileRefValidationErrors(t *testing.T) {
	// The failing field name is stamped onto the error so the user learns which
	// prose field broke — assert it for each field, not just body. A directory
	// path opens fine but fails at read, exercising ReadFile's read branch.
	dir := t.TempDir()
	for _, tc := range []struct {
		raw, field string
	}{
		{`{"title":"x","body":{"@file":""}}`, "body"},
		{`{"title":"x","body":{}}`, "body"}, // no @file key → empty path → resolve error
		{`{"title":"x","body":{"@file":"/no/such/file.md"}}`, "body"},
		{`{"title":"x","body":{"@file":"` + dir + `"}}`, "body"},
		{`{"title":"x","outcome":{"@file":""}}`, "outcome"},
		{`{"title":"x","conditions":{"@file":"/no/such/file.md"}}`, "conditions"},
	} {
		t.Run(tc.raw, func(t *testing.T) {
			var params db.CreateParams
			require.NoError(t, strictDecode([]byte(tc.raw), &params))
			err := db.ResolveCreateProse(&params)
			var ve *thingserr.ValidationError
			require.ErrorAs(t, err, &ve)
			assert.Equal(t, tc.field, ve.Field)
		})
	}

	var params db.CreateParams
	err := strictDecode([]byte(`{"title":"x","body":{"@file":"body.md","extra":true}}`), &params)
	require.Error(t, err)
	assert.Equal(t, "invalid_json", thingserr.AsStructured(err).ErrorCode())
	assert.Contains(t, err.Error(), "unknown field")
}

func TestProseLiteralStringsAndUpdateOmitNil(t *testing.T) {
	conn := testConn(t)
	const createLiteral = "\x00things-file-ref:/tmp/body.md"
	const updateLiteral = "\x00things-literal:/tmp/body.md"

	var create db.CreateParams
	createRaw, err := json.Marshal(map[string]string{
		"title":      "x",
		"body":       createLiteral,
		"outcome":    "plain outcome",
		"conditions": "plain conditions",
	})
	require.NoError(t, err)
	require.NoError(t, strictDecode(createRaw, &create))
	require.NoError(t, db.ResolveCreateProse(&create))
	assert.Equal(t, createLiteral, create.Body.Literal())
	assert.Equal(t, "plain outcome", create.Outcome.Literal())
	assert.Equal(t, "plain conditions", create.Conditions.Literal())

	created, err := db.CreateThing(conn, create)
	require.NoError(t, err)
	got, err := db.GetThing(conn, created.ID)
	require.NoError(t, err)
	assert.Equal(t, createLiteral, got.Body)

	var updateLine updateLine
	updateRaw, err := json.Marshal(map[string]string{"body": updateLiteral})
	require.NoError(t, err)
	require.NoError(t, strictDecode(updateRaw, &updateLine))
	require.NoError(t, db.ResolveUpdateProse(&updateLine.UpdateParams))
	_, _, err = db.UpdateThing(conn, created.ID, updateLine.UpdateParams)
	require.NoError(t, err)
	got, err = db.GetThing(conn, created.ID)
	require.NoError(t, err)
	assert.Equal(t, updateLiteral, got.Body)

	var update db.UpdateParams
	require.NoError(t, strictDecode([]byte(`{}`), &update))
	require.NoError(t, db.ResolveUpdateProse(&update))
	assert.Nil(t, update.Body)
	assert.Nil(t, update.Outcome)
	assert.Nil(t, update.Conditions)
}

// TestProseFileRefDeclarationGateUsesResolvedContents pins that a file ref
// resolving to blank content still trips the declaration gate. The gate is
// schema-first on the create path now (internal/schema.Validate, run by the
// applier), so this drives the real applier — bare db.CreateThing/UpdateThing
// calls no longer run it (see internal/db/thing.go's storage-boundary docs) —
// and the applier resolves prose before schema-validating so the gate sees real
// content, not the {"@file":...} sentinel.
func TestProseFileRefDeclarationGateUsesResolvedContents(t *testing.T) {
	conn := testConn(t)
	dir := t.TempDir()
	outcomePath := writeTestFile(t, dir, "outcome.md", "   \n")

	var create db.CreateParams
	require.NoError(t, strictDecode([]byte(`{"title":"x","status":"planned","outcome":{"@file":"`+outcomePath+`"}}`), &create))
	a := newApplier(conn)
	_, err := a.applyNew(applyNewOp{CreateParams: create})
	require.Error(t, err)
	assert.Equal(t, "validation", thingserr.AsStructured(err).ErrorCode())

	thing, err := db.CreateThing(conn, db.CreateParams{Title: "x"})
	require.NoError(t, err)
	raw := json.RawMessage(`{"id":"` + thing.ID + `","status":"planned","outcome":{"@file":"` + outcomePath + `"}}`)
	var update applyUpdateOp
	require.NoError(t, strictDecode(raw, &update))
	_, err = a.applyUpdate(update, raw)
	require.Error(t, err)
	assert.Equal(t, "validation", thingserr.AsStructured(err).ErrorCode())
}

// A file ref that reaches storage without the resolve pass is a programmer
// error — it must fail loudly (code "internal"), not silently persist "".
func TestProseFileRefUnresolvedAtStorageIsInternalError(t *testing.T) {
	conn := testConn(t)

	var create db.CreateParams
	require.NoError(t, strictDecode([]byte(`{"title":"x","body":{"@file":"body.md"}}`), &create))
	_, err := db.CreateThing(conn, create) // deliberately skip ResolveCreateProse
	require.Error(t, err)
	assert.Equal(t, "internal", thingserr.AsStructured(err).ErrorCode())

	thing, err := db.CreateThing(conn, db.CreateParams{Title: "y"})
	require.NoError(t, err)
	var update updateLine
	require.NoError(t, strictDecode([]byte(`{"body":{"@file":"body.md"}}`), &update))
	_, _, err = db.UpdateThing(conn, thing.ID, update.UpdateParams) // skip resolve
	require.Error(t, err)
	assert.Equal(t, "internal", thingserr.AsStructured(err).ErrorCode())
}

func TestProseFileRefKeepsTopLevelUnknownFieldRejection(t *testing.T) {
	var params db.CreateParams
	err := strictDecode([]byte(`{"title":"x","_blocks":[]}`), &params)
	require.Error(t, err)
	assert.Equal(t, "invalid_json", thingserr.AsStructured(err).ErrorCode())
	assert.Contains(t, err.Error(), "unknown field")
}

func writeTestFile(t *testing.T, dir, name, content string) string {
	t.Helper()
	path := filepath.Join(dir, name)
	require.NoError(t, os.WriteFile(path, []byte(content), 0o644))
	return path
}
