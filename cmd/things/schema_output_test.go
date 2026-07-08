package main

import (
	"encoding/json"
	"testing"

	jsonschemav6 "github.com/santhosh-tekuri/jsonschema/v6"
	"github.com/stretchr/testify/require"

	"github.com/michaeldwan/things/internal/db"
	"github.com/michaeldwan/things/internal/schema"
)

func TestMutationOutputsValidateAgainstPublishedSchemas(t *testing.T) {
	conn := testConn(t)
	a := newApplier(conn)

	newRes, err := a.applyNew(applyNewOp{CreateParams: db.CreateParams{Title: "created"}})
	require.NoError(t, err)
	validateCommandOutput(t, "new", newRes)
	validateCommandOutput(t, "apply", newRes)

	created := newRes.record.(db.Thing)
	title := "updated"
	updateRes, err := a.applyUpdate(applyUpdateOp{UpdateLine: updateLine{ID: created.ID, UpdateParams: db.UpdateParams{Title: &title}}}, json.RawMessage(`{"id":"`+created.ID+`","title":"updated"}`))
	require.NoError(t, err)
	validateCommandOutput(t, "update", updateRes)

	left, err := db.CreateThing(conn, db.CreateParams{Title: "left"})
	require.NoError(t, err)
	right, err := db.CreateThing(conn, db.CreateParams{Title: "right"})
	require.NoError(t, err)
	linkRes, err := a.applyEdge(applyEdgeOp{LinkLine: linkLine{Source: left.ID, Target: right.ID, CreateEdgeParams: db.CreateEdgeParams{Type: db.EdgeTypeRelatesTo}}}, false)
	require.NoError(t, err)
	validateCommandOutput(t, "link", linkRes)
	validateCommandOutput(t, "apply", linkRes)

	unlinkRes, err := a.applyEdge(applyEdgeOp{LinkLine: linkLine{Source: left.ID, Target: right.ID, CreateEdgeParams: db.CreateEdgeParams{Type: db.EdgeTypeRelatesTo}}}, true)
	require.NoError(t, err)
	validateCommandOutput(t, "unlink", unlinkRes)

	parent, err := db.CreateThing(conn, db.CreateParams{Title: "parent"})
	require.NoError(t, err)
	child, err := db.CreateThing(conn, db.CreateParams{Title: "child"})
	require.NoError(t, err)
	_, _, err = db.CreateEdge(conn, child.ID, parent.ID, db.CreateEdgeParams{Type: db.EdgeTypeChildOf})
	require.NoError(t, err)
	deleteRes, err := a.applyDelete(applyDeleteOp{DeleteLine: deleteLine{ID: parent.ID}})
	require.NoError(t, err)
	require.NotEmpty(t, deleteRes.effects, "delete fixture must exercise real cascade/effects output")
	validateCommandOutput(t, "delete", deleteRes)
	validateCommandOutput(t, "apply", deleteRes)
}

func validateCommandOutput(t *testing.T, cmd string, res opResult) {
	t.Helper()
	wrapped, err := wrapResult(res.record, res.effects)
	require.NoError(t, err)
	validateOutputValue(t, cmd, wrapped)
}

func validateOutputValue(t *testing.T, cmd string, value any) {
	t.Helper()
	c, ok := schema.For(cmd)
	require.True(t, ok)
	require.NotNil(t, c.Output)

	id, _ := c.Output["$id"].(string)
	require.NotEmpty(t, id)
	b, err := json.Marshal(c.Output)
	require.NoError(t, err)
	var doc any
	require.NoError(t, json.Unmarshal(b, &doc))
	compiler := jsonschemav6.NewCompiler()
	require.NoError(t, compiler.AddResource(id, doc))
	sch, err := compiler.Compile(id)
	require.NoError(t, err)

	b, err = json.Marshal(value)
	require.NoError(t, err)
	var inst any
	require.NoError(t, json.Unmarshal(b, &inst))
	require.NoError(t, sch.Validate(inst), "%s output must validate against its published schema: %s", cmd, b)
}
