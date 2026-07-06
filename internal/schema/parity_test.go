package schema_test

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"testing"

	"github.com/santhosh-tekuri/jsonschema/v6"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"zombiezen.com/go/sqlite"

	"github.com/michaeldwan/things/internal/db"
	"github.com/michaeldwan/things/internal/schema"
)

// The parity suite pins the emitted JSON Schemas to the real validators: for a
// curated corpus, a payload is accepted by the schema iff it's accepted by the
// CLI's decode + db-validator pipeline. Rules a static schema cannot express
// (edge self-loops, cycle detection, $ref resolution, every update-path
// cross-field gate) are intentionally absent from both the schemas and this
// corpus; they are the CLI-only boundary documented in schema.go.

// compileInput compiles a command's input schema, normalizing number types by
// round-tripping through encoding/json the way a loaded schema document would
// arrive.
func compileInput(t *testing.T, cmd string) *jsonschema.Schema {
	t.Helper()
	c, ok := schema.For(cmd)
	require.True(t, ok, "no schema for command %q", cmd)
	require.NotNil(t, c.Input, "command %q has no input schema", cmd)

	id, _ := c.Input["$id"].(string)
	require.NotEmpty(t, id, "input schema missing $id")

	b, err := json.Marshal(c.Input)
	require.NoError(t, err)
	var doc any
	require.NoError(t, json.Unmarshal(b, &doc))

	comp := jsonschema.NewCompiler()
	require.NoError(t, comp.AddResource(id, doc))
	sch, err := comp.Compile(id)
	require.NoError(t, err)
	return sch
}

func schemaAccepts(sch *jsonschema.Schema, payload string) bool {
	var inst any
	if err := json.Unmarshal([]byte(payload), &inst); err != nil {
		return false
	}
	return sch.Validate(inst) == nil
}

// strictDecode mirrors cmd/things/stream.go: unknown top-level keys and
// trailing data are rejected, matching the real mutation pipeline.
func strictDecode(raw []byte, v any) error {
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.DisallowUnknownFields()
	if err := dec.Decode(v); err != nil {
		return err
	}
	if dec.More() {
		return errors.New("unexpected trailing data")
	}
	return nil
}

type parityCase struct {
	name    string
	command string
	payload string
	valid   bool
}

func TestSchemaValidatorParity(t *testing.T) {
	setupProseFiles(t)
	d := openTempDB(t)
	conn, err := d.Conn(context.Background())
	require.NoError(t, err)
	defer d.Put(conn)

	// Seed rows for the commands whose validators need existing things.
	seedA := mustCreate(t, conn, db.CreateParams{Title: "seed a", Type: "work"})
	seedB := mustCreate(t, conn, db.CreateParams{Title: "seed b", Type: "work"})

	cliAccepts := func(t *testing.T, c parityCase) bool {
		switch c.command {
		case "new":
			return runNew(conn, []byte(c.payload)) == nil
		case "comment":
			return runComment(conn, seedA, []byte(c.payload)) == nil
		case "update":
			return runUpdate(conn, []byte(c.payload)) == nil
		case "link":
			return runLink(conn, []byte(c.payload)) == nil
		case "apply":
			return runApplyOp(conn, []byte(c.payload)) == nil
		default:
			require.Fail(t, "no CLI runner", "command %q", c.command)
			return false
		}
	}

	cases := slices.Concat(newCases(), commentCases(), updateCases(seedA), linkCases(seedA, seedB), applyCases(seedA))

	schemas := map[string]*jsonschema.Schema{}
	for _, c := range cases {
		if _, ok := schemas[c.command]; !ok {
			schemas[c.command] = compileInput(t, c.command)
		}
	}

	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			schemaOK := schemaAccepts(schemas[c.command], c.payload)
			cliOK := cliAccepts(t, c)
			assert.Equal(t, c.valid, schemaOK, "schema verdict")
			assert.Equal(t, c.valid, cliOK, "CLI verdict")
			assert.Equal(t, schemaOK, cliOK, "schema and CLI must agree")
		})
	}
}

func newCases() []parityCase {
	return []parityCase{
		{"new/minimal_work", "new", `{"title":"x","type":"work"}`, true},
		{"new/planned_with_declaration", "new", `{"title":"x","type":"work","status":"planned","outcome":"ship it","conditions":"merged"}`, true},
		{"new/type_optional_defaults_work", "new", `{"title":"x"}`, true},
		{"new/work_done_with_message", "new", `{"title":"x","type":"work","status":"done","message":"landed"}`, true},
		{"new/work_with_subtype", "new", `{"title":"x","type":"work","subtype":"plan"}`, true},
		{"new/typed_scopes", "new", `{"title":"x","type":"work","scopes":["project:foo","git:github.com/x/y"]}`, true},
		{"new/prose_field_file_refs", "new", `{"title":"x","type":"work","status":"planned","body":{"@file":"body.md"},"outcome":{"@file":"outcome.md"},"conditions":{"@file":"conditions.md"}}`, true},

		{"new/missing_title", "new", `{"type":"work"}`, false},
		{"new/empty_title", "new", `{"title":"","type":"work"}`, false},
		{"new/bad_status", "new", `{"title":"x","type":"work","status":"bogus"}`, false},
		{"new/legacy_type", "new", `{"title":"x","type":"task"}`, false},
		{"new/record_type_rejected", "new", `{"title":"x","type":"comment"}`, false},
		{"new/unknown_type_rejected", "new", `{"title":"x","type":"frob"}`, false},
		{"new/unknown_key", "new", `{"title":"x","type":"work","frobnicate":1}`, false},
		{"new/planned_no_outcome", "new", `{"title":"x","type":"work","status":"planned"}`, false},
		{"new/planned_no_conditions", "new", `{"title":"x","type":"work","status":"planned","outcome":"ship it"}`, false},
		{"new/planned_whitespace_outcome", "new", `{"title":"x","type":"work","status":"planned","outcome":"   ","conditions":"merged"}`, false},
		{"new/planned_whitespace_conditions", "new", `{"title":"x","type":"work","status":"planned","outcome":"ship it","conditions":"   "}`, false},
		{"new/prose_file_empty_path", "new", `{"title":"x","body":{"@file":""}}`, false},
		{"new/prose_file_missing_key", "new", `{"title":"x","body":{}}`, false},
		{"new/prose_file_unknown_key", "new", `{"title":"x","body":{"@file":"body.md","extra":true}}`, false},
		{"new/work_terminal_no_message", "new", `{"title":"x","type":"work","status":"canceled","outcome":"y"}`, false},
		{"new/terminal_no_message_no_type", "new", `{"title":"x","status":"canceled","outcome":"y"}`, false},
		{"new/title_control_char", "new", `{"title":"a\u0001b","type":"work"}`, false},
		{"new/reserved_property_key", "new", `{"title":"x","type":"work","properties":{"outcome":"z"}}`, false},
	}
}

func commentCases() []parityCase {
	return []parityCase{
		{"comment/body_file_ref", "comment", `{"body":{"@file":"comment.md"}}`, true},
		{"comment/body_file_empty_path", "comment", `{"body":{"@file":""}}`, false},
	}
}

func updateCases(id string) []parityCase {
	return []parityCase{
		{"update/prose_field_file_refs", "update", `{"id":"` + id + `","body":{"@file":"body.md"},"outcome":{"@file":"outcome.md"},"conditions":{"@file":"conditions.md"}}`, true},
	}
}

func applyCases(id string) []parityCase {
	return []parityCase{
		{"apply/valid_new_op", "apply", `{"op":"new","ref":"$p","title":"x","type":"work"}`, true},
		{"apply/new_op_type_optional", "apply", `{"op":"new","title":"x"}`, true},
		{"apply/new_op_prose_field_file_refs", "apply", `{"op":"new","title":"x","status":"planned","body":{"@file":"body.md"},"outcome":{"@file":"outcome.md"},"conditions":{"@file":"conditions.md"}}`, true},
		{"apply/update_op_prose_field_file_refs", "apply", `{"op":"update","id":"` + id + `","body":{"@file":"body.md"},"outcome":{"@file":"outcome.md"},"conditions":{"@file":"conditions.md"}}`, true},
		{"apply/update_op_prose_file_empty_path", "apply", `{"op":"update","id":"` + id + `","body":{"@file":""}}`, false},
		{"apply/update_op_prose_file_unknown_key", "apply", `{"op":"update","id":"` + id + `","body":{"@file":"body.md","extra":true}}`, false},
		{"apply/unknown_op", "apply", `{"op":"frobnicate","title":"x"}`, false},
		{"apply/missing_op", "apply", `{"title":"x","type":"work"}`, false},
		{"apply/new_op_unknown_key", "apply", `{"op":"new","title":"x","type":"work","frob":1}`, false},
		{"apply/new_op_bad_type", "apply", `{"op":"new","title":"x","type":"epic"}`, false},
		{"apply/new_op_record_type", "apply", `{"op":"new","title":"x","type":"comment"}`, false},
		{"apply/valid_delete_op", "apply", `{"op":"delete","id":"abc"}`, true},
		{"apply/delete_op_ref", "apply", `{"op":"delete","id":"$p"}`, true},
		{"apply/delete_op_unknown_key", "apply", `{"op":"delete","id":"x","frob":1}`, false},
		{"apply/delete_op_missing_id", "apply", `{"op":"delete"}`, false},
	}
}

func linkCases(a, b string) []parityCase {
	mk := func(body string) string { return body }
	return []parityCase{
		{"link/valid_child_of", "link", mk(`{"source":"` + a + `","target":"` + b + `","type":"child_of"}`), true},
		{"link/bad_type", "link", mk(`{"source":"` + a + `","target":"` + b + `","type":"bogus"}`), false},
		{"link/missing_type", "link", mk(`{"source":"` + a + `","target":"` + b + `"}`), false},
		{"link/unknown_key", "link", mk(`{"source":"` + a + `","target":"` + b + `","type":"blocks","x":1}`), false},
	}
}

// --- real-validator runners -----------------------------------------------

func runNew(conn *sqlite.Conn, raw []byte) error {
	var p db.CreateParams
	if err := strictDecode(raw, &p); err != nil {
		return err
	}
	if err := db.ResolveCreateProse(&p); err != nil {
		return err
	}
	_, err := db.CreateThing(conn, p)
	return err
}

func runComment(conn *sqlite.Conn, targetID string, raw []byte) error {
	var line struct {
		Title string        `json:"title,omitempty"`
		Body  db.ProseField `json:"body"`
	}
	if err := strictDecode(raw, &line); err != nil {
		return err
	}
	if err := db.ResolveProse("body", &line.Body); err != nil {
		return err
	}
	_, err := db.CreateComment(conn, db.CreateCommentParams{Title: line.Title, Body: line.Body.Literal()}, []string{targetID})
	return err
}

func runUpdate(conn *sqlite.Conn, raw []byte) error {
	var line struct {
		ID string `json:"id"`
		db.UpdateParams
	}
	if err := strictDecode(raw, &line); err != nil {
		return err
	}
	if line.ID == "" {
		return errors.New("id: required")
	}
	if err := db.ResolveUpdateProse(&line.UpdateParams); err != nil {
		return err
	}
	_, _, err := db.UpdateThing(conn, line.ID, line.UpdateParams)
	return err
}

func runLink(conn *sqlite.Conn, raw []byte) error {
	var line struct {
		Source string `json:"source"`
		Target string `json:"target"`
		db.CreateEdgeParams
	}
	if err := strictDecode(raw, &line); err != nil {
		return err
	}
	_, _, err := db.CreateEdge(conn, line.Source, line.Target, line.CreateEdgeParams)
	return err
}

// runApplyOp mirrors apply.go's dispatch: read the op tag, then strict-decode
// into the matching op struct and run that op's validators.
func runApplyOp(conn *sqlite.Conn, raw []byte) error {
	var env struct {
		Op string `json:"op"`
	}
	if err := json.Unmarshal(raw, &env); err != nil {
		return err
	}
	switch env.Op {
	case "new":
		var line struct {
			Op  string `json:"op"`
			Ref string `json:"ref,omitempty"`
			db.CreateParams
		}
		if err := strictDecode(raw, &line); err != nil {
			return err
		}
		if err := db.ResolveCreateProse(&line.CreateParams); err != nil {
			return err
		}
		_, err := db.CreateThing(conn, line.CreateParams)
		return err
	case "":
		return errors.New("op required")
	case "update":
		var line struct {
			Op string `json:"op"`
			ID string `json:"id"`
			db.UpdateParams
		}
		if err := strictDecode(raw, &line); err != nil {
			return err
		}
		if line.ID == "" {
			return errors.New("id: required")
		}
		if err := db.ResolveUpdateProse(&line.UpdateParams); err != nil {
			return err
		}
		_, _, err := db.UpdateThing(conn, line.ID, line.UpdateParams)
		return err
	case "link", "unlink":
		// Decode-only parity for edge op kinds; their full validators need
		// resolved pairs covered elsewhere.
		return nil
	case "delete":
		// Decode-only: strict-decode into the delete op struct (catching unknown
		// keys) but don't run DeleteThing — it needs a resolved existing row.
		// Mirror applyDelete's id-required guard so schema and CLI agree on a
		// missing-id payload (the schema requires id; apply has no positional path).
		var line struct {
			Op string `json:"op"`
			ID string `json:"id,omitempty"`
		}
		if err := strictDecode(raw, &line); err != nil {
			return err
		}
		if line.ID == "" {
			return errors.New("id: required")
		}
		return nil
	default:
		return errors.New("unknown op")
	}
}

// --- test DB helper -------------------------------------------------------

func setupProseFiles(t *testing.T) {
	t.Helper()
	dir := t.TempDir()
	t.Chdir(dir)
	files := map[string]string{
		"body.md":       "body\n",
		"outcome.md":    "outcome\n",
		"conditions.md": "conditions\n",
		"comment.md":    "comment\n",
	}
	for name, content := range files {
		require.NoError(t, os.WriteFile(filepath.Join(dir, name), []byte(content), 0o644))
	}
}

func openTempDB(t *testing.T) *db.DB {
	t.Helper()
	path := filepath.Join(t.TempDir(), "parity.db")
	d, err := db.Open(path)
	require.NoError(t, err)
	t.Cleanup(func() { _ = d.Close() })
	return d
}

func mustCreate(t *testing.T, conn *sqlite.Conn, p db.CreateParams) string {
	t.Helper()
	thing, err := db.CreateThing(conn, p)
	require.NoError(t, err)
	return thing.ID
}
