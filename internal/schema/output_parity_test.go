package schema_test

import (
	"context"
	"encoding/json"
	"testing"

	"github.com/santhosh-tekuri/jsonschema/v6"
	"github.com/stretchr/testify/require"

	"github.com/michaeldwan/things/internal/db"
	"github.com/michaeldwan/things/internal/schema"
)

// compileOutput compiles a command's output schema the same way compileInput
// compiles its input schema.
func compileOutput(t *testing.T, cmd string) *jsonschema.Schema {
	t.Helper()
	c, ok := schema.For(cmd)
	require.True(t, ok, "no schema for command %q", cmd)
	require.NotNil(t, c.Output, "command %q has no output schema", cmd)

	id, _ := c.Output["$id"].(string)
	require.NotEmpty(t, id, "output schema missing $id")

	b, err := json.Marshal(c.Output)
	require.NoError(t, err)
	var doc any
	require.NoError(t, json.Unmarshal(b, &doc))

	comp := jsonschema.NewCompiler()
	require.NoError(t, comp.AddResource(id, doc))
	sch, err := comp.Compile(id)
	require.NoError(t, err)
	return sch
}

// buildOutputLine mirrors emitResult (cmd/things/fields.go): marshal the
// record, then inject the effects list under "effects" when non-empty. This
// is the same shape the CLI actually emits, reproduced here without importing
// package main (a command, not a library).
func buildOutputLine(t *testing.T, thing db.Thing, effects []db.Effect) []byte {
	t.Helper()
	b, err := json.Marshal(thing)
	require.NoError(t, err)
	var m map[string]any
	require.NoError(t, json.Unmarshal(b, &m))
	if len(effects) > 0 {
		m["effects"] = effects
	}
	out, err := json.Marshal(m)
	require.NoError(t, err)
	return out
}

// TestSchemaOutputParity is the output-side tripwire this package pins
// alongside the input-side TestSchemaValidatorParity: it drives one real
// cascade — a cancel that closes an open child_of descendant — through the
// actual db-layer mutation and db.EffectsFromClosure, validates the resulting
// output line against the published `update` output schema, and confirms the
// same schema's additionalProperties:false rejects that line once an
// undocumented key is spliced in. A splice that reintroduced an undocumented
// key on a real mutation's output would fail this test.
func TestSchemaOutputParity(t *testing.T) {
	d := openTempDB(t)
	conn, err := d.Conn(context.Background())
	require.NoError(t, err)
	defer d.Put(conn)

	parent, err := db.CreateThing(conn, db.CreateParams{Title: "parent", Type: db.ThingTypeWork})
	require.NoError(t, err)
	child, err := db.CreateThing(conn, db.CreateParams{Title: "child", Type: db.ThingTypeWork})
	require.NoError(t, err)
	_, _, err = db.CreateEdge(conn, child.ID, parent.ID, db.CreateEdgeParams{Type: db.EdgeTypeChildOf})
	require.NoError(t, err)

	canceled := db.StatusCanceled
	updated, outcome, err := db.UpdateThing(conn, parent.ID, db.UpdateParams{
		Status:  &canceled,
		Message: "closing out, no longer needed",
	})
	require.NoError(t, err)
	require.NotEmpty(t, outcome.CascadedDescendants, "expected the cancel to cascade over the open child")

	effects := db.EffectsFromClosure(outcome)
	require.NotEmpty(t, effects, "expected the cascaded descendant to surface as an effect")

	line := buildOutputLine(t, updated, effects)
	sch := compileOutput(t, "update")

	var inst any
	require.NoError(t, json.Unmarshal(line, &inst))
	require.NoError(t, sch.Validate(inst), "real cascade output must validate against the published update schema")

	// Tripwire: splice an undocumented key into the same real output and
	// confirm additionalProperties:false rejects it. If it didn't, the schema
	// would silently tolerate an undocumented key reintroduced by a future
	// change — the exact regression this test guards against.
	var spliced map[string]any
	require.NoError(t, json.Unmarshal(line, &spliced))
	spliced["totally_undocumented_field"] = "splice"
	require.Error(t, sch.Validate(spliced), "schema must reject an undocumented top-level key")
}
