package db

import (
	"encoding/json"
	"strings"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestCreateThingAutoChange(t *testing.T) {
	_, conn := connForTest(t)

	thing, err := CreateThing(conn, CreateParams{
		Title:      "X",
		Body:       "hello",
		Type:       string(ThingTypeWork),
		Properties: map[string]json.RawMessage{"priority": json.RawMessage(`"high"`)},
		Message:    "spawned",
	})
	require.NoError(t, err)

	changes, err := GetChangesForThing(conn, thing.ID)
	require.NoError(t, err)
	require.Len(t, changes, 1)
	c := changes[0]
	assert.Equal(t, "create", c.Op)
	assert.Equal(t, "thing", c.SubjectKind)
	assert.Equal(t, "spawned", c.Message)
	assert.NotEmpty(t, c.CreatedAt)

	var d map[string]any
	require.NoError(t, json.Unmarshal(c.Diff, &d))
	fields, _ := d["fields"].(map[string]any)
	require.NotNil(t, fields)
	assert.Contains(t, fields, "title")
	assert.Contains(t, fields, "body")
	assert.Contains(t, fields, "status")
	assert.Contains(t, fields, "type")
	titleField := fields["title"].(map[string]any)
	assert.Nil(t, titleField["old"])
	assert.Equal(t, "X", titleField["new"])

	props, _ := d["properties"].(map[string]any)
	require.NotNil(t, props)
	require.Contains(t, props, "priority")
	pri := props["priority"].(map[string]any)
	assert.Equal(t, "set", pri["action"])
	assert.Nil(t, pri["old"])
	assert.Equal(t, "high", pri["new"])
}

func TestUpdateThingAutoChange(t *testing.T) {
	_, conn := connForTest(t)

	thing, err := CreateThing(conn, CreateParams{Title: "X", Type: string(ThingTypeWork)})
	require.NoError(t, err)

	status := "active"
	outcome := "o" // active is gated: outcome required to advance past observed
	pri := json.RawMessage(`"high"`)
	_, err = UpdateThing(conn, thing.ID, UpdateParams{
		Status:     &status,
		Outcome:    &outcome,
		Properties: map[string]json.RawMessage{"priority": pri},
		Message:    "starting",
	})
	require.NoError(t, err)

	changes, err := GetChangesForThing(conn, thing.ID)
	require.NoError(t, err)
	require.Len(t, changes, 2) // create + update
	up := changes[1]
	assert.Equal(t, "update", up.Op)
	assert.Equal(t, "starting", up.Message)

	var d map[string]any
	require.NoError(t, json.Unmarshal(up.Diff, &d))
	fields := d["fields"].(map[string]any)
	statusField := fields["status"].(map[string]any)
	assert.Equal(t, "observed", statusField["old"])
	assert.Equal(t, "active", statusField["new"])

	props := d["properties"].(map[string]any)
	priChange := props["priority"].(map[string]any)
	assert.Equal(t, "set", priChange["action"])
	assert.Nil(t, priChange["old"])
	assert.Equal(t, "high", priChange["new"])
}

func TestUpdateFieldsOnlyDiff(t *testing.T) {
	_, conn := connForTest(t)

	thing, err := CreateThing(conn, CreateParams{Title: "X", Type: string(ThingTypeWork)})
	require.NoError(t, err)

	status := "active"
	outcome := "o" // active is gated; outcome travels in the same fields diff
	_, err = UpdateThing(conn, thing.ID, UpdateParams{Status: &status, Outcome: &outcome})
	require.NoError(t, err)

	changes, _ := GetChangesForThing(conn, thing.ID)
	require.Len(t, changes, 2)
	var d map[string]any
	require.NoError(t, json.Unmarshal(changes[1].Diff, &d))
	assert.Contains(t, d, "fields")
	assert.NotContains(t, d, "properties")
}

func TestUpdatePropertiesOnlyDiff(t *testing.T) {
	_, conn := connForTest(t)

	thing, err := CreateThing(conn, CreateParams{Title: "X", Type: string(ThingTypeWork)})
	require.NoError(t, err)

	_, err = UpdateThing(conn, thing.ID, UpdateParams{
		Properties: map[string]json.RawMessage{"area": json.RawMessage(`"spine"`)},
	})
	require.NoError(t, err)

	changes, _ := GetChangesForThing(conn, thing.ID)
	require.Len(t, changes, 2)
	var d map[string]any
	require.NoError(t, json.Unmarshal(changes[1].Diff, &d))
	assert.NotContains(t, d, "fields")
	assert.Contains(t, d, "properties")
}

func TestUpdateNoOpEmitsEmptyDiff(t *testing.T) {
	_, conn := connForTest(t)

	thing, err := CreateThing(conn, CreateParams{Title: "X", Type: string(ThingTypeWork)})
	require.NoError(t, err)

	sameTitle := "X"
	_, err = UpdateThing(conn, thing.ID, UpdateParams{Title: &sameTitle})
	require.NoError(t, err)

	changes, _ := GetChangesForThing(conn, thing.ID)
	require.Len(t, changes, 2, "row is still written even when nothing actually changed")
	assert.JSONEq(t, "{}", string(changes[1].Diff))
}

func TestUpdateDeleteAbsentPropertyIsNoOpDiff(t *testing.T) {
	_, conn := connForTest(t)

	thing, err := CreateThing(conn, CreateParams{Title: "X", Type: string(ThingTypeWork)})
	require.NoError(t, err)

	_, err = UpdateThing(conn, thing.ID, UpdateParams{
		Properties: map[string]json.RawMessage{"never_set": json.RawMessage("null")},
	})
	require.NoError(t, err)

	changes, _ := GetChangesForThing(conn, thing.ID)
	require.Len(t, changes, 2)
	var d map[string]any
	require.NoError(t, json.Unmarshal(changes[1].Diff, &d))
	assert.NotContains(t, d, "properties", "deleting a never-set property must not appear in the diff")
}

func TestUpdateThingDeletePropertyDiff(t *testing.T) {
	_, conn := connForTest(t)

	thing, err := CreateThing(conn, CreateParams{
		Title:      "X",
		Type:       string(ThingTypeWork),
		Properties: map[string]json.RawMessage{"priority": json.RawMessage(`"high"`)},
	})
	require.NoError(t, err)

	_, err = UpdateThing(conn, thing.ID, UpdateParams{
		Properties: map[string]json.RawMessage{"priority": json.RawMessage("null")},
	})
	require.NoError(t, err)

	changes, err := GetChangesForThing(conn, thing.ID)
	require.NoError(t, err)
	require.Len(t, changes, 2)

	var d map[string]any
	require.NoError(t, json.Unmarshal(changes[1].Diff, &d))
	props := d["properties"].(map[string]any)
	priChange := props["priority"].(map[string]any)
	assert.Equal(t, "delete", priChange["action"])
	assert.Equal(t, "high", priChange["old"])
	assert.Nil(t, priChange["new"])
}

func TestCreateEdgeAutoChange(t *testing.T) {
	_, conn := connForTest(t)

	a, err := CreateThing(conn, CreateParams{Title: "A", Type: string(ThingTypeWork)})
	require.NoError(t, err)
	b, err := CreateThing(conn, CreateParams{Title: "B", Type: string(ThingTypeWork)})
	require.NoError(t, err)

	_, err = CreateEdge(conn, a.ID, b.ID, CreateEdgeParams{Type: "child_of", Message: "linking"})
	require.NoError(t, err)

	changes, err := GetChangesForEdge(conn, a.ID, b.ID, "child_of")
	require.NoError(t, err)
	require.Len(t, changes, 1)
	c := changes[0]
	assert.Equal(t, "link", c.Op)
	assert.Equal(t, "edge", c.SubjectKind)
	assert.Equal(t, "linking", c.Message)

	var d map[string]any
	require.NoError(t, json.Unmarshal(c.Diff, &d))
	edge := d["edge"].(map[string]any)
	assert.Equal(t, "link", edge["action"])
	assert.Equal(t, a.ID, edge["source_id"])
	assert.Equal(t, b.ID, edge["target_id"])
	assert.Equal(t, "child_of", edge["type"])
}

func TestDeleteEdgeAutoChange(t *testing.T) {
	_, conn := connForTest(t)

	a, err := CreateThing(conn, CreateParams{Title: "A", Type: string(ThingTypeWork)})
	require.NoError(t, err)
	b, err := CreateThing(conn, CreateParams{Title: "B", Type: string(ThingTypeWork)})
	require.NoError(t, err)

	_, err = CreateEdge(conn, a.ID, b.ID, CreateEdgeParams{Type: "blocks", Reason: "because"})
	require.NoError(t, err)
	_, err = DeleteEdge(conn, a.ID, b.ID, DeleteEdgeParams{Type: "blocks", Message: "removing"})
	require.NoError(t, err)

	changes, err := GetChangesForEdge(conn, a.ID, b.ID, "blocks")
	require.NoError(t, err)
	require.Len(t, changes, 2)
	un := changes[1]
	assert.Equal(t, "unlink", un.Op)
	assert.Equal(t, "removing", un.Message)

	var d map[string]any
	require.NoError(t, json.Unmarshal(un.Diff, &d))
	edge := d["edge"].(map[string]any)
	assert.Equal(t, "unlink", edge["action"])
	assert.Equal(t, a.ID, edge["source_id"])
	assert.Equal(t, b.ID, edge["target_id"])
	assert.Equal(t, "blocks", edge["type"])
	reason := edge["reason"].(map[string]any)
	assert.Equal(t, "because", reason["old"])
	assert.Nil(t, reason["new"])
}

// TestFailedUpdateValidationWritesNoChange covers pre-tx validation rejection:
// the bad status is caught before WithTx opens, so no change row is written.
func TestFailedUpdateValidationWritesNoChange(t *testing.T) {
	_, conn := connForTest(t)

	thing, err := CreateThing(conn, CreateParams{Title: "X", Type: string(ThingTypeWork)})
	require.NoError(t, err)

	bad := "definitely-not-valid"
	_, err = UpdateThing(conn, thing.ID, UpdateParams{Status: &bad})
	require.Error(t, err)

	changes, err := GetChangesForThing(conn, thing.ID)
	require.NoError(t, err)
	assert.Len(t, changes, 1, "only the create change should exist; failed update must not write")
}

// TestCycleEdgeRollsBackChangeRow forces a failure *inside* WithTx (cycle
// detection runs after the UPDATE...RETURNING attempt has been prepared) to
// prove transactional atomicity: the change row is rolled back with the edge.
func TestCycleEdgeRollsBackChangeRow(t *testing.T) {
	_, conn := connForTest(t)

	a, err := CreateThing(conn, CreateParams{Title: "A", Type: string(ThingTypeWork)})
	require.NoError(t, err)
	b, err := CreateThing(conn, CreateParams{Title: "B", Type: string(ThingTypeWork)})
	require.NoError(t, err)

	_, err = CreateEdge(conn, a.ID, b.ID, CreateEdgeParams{Type: "blocks"})
	require.NoError(t, err)

	// b blocks a would close the cycle a→b→a.
	_, err = CreateEdge(conn, b.ID, a.ID, CreateEdgeParams{Type: "blocks"})
	require.Error(t, err)

	// No change row for the rejected (b, a, blocks) edge.
	changes, err := GetChangesForEdge(conn, b.ID, a.ID, "blocks")
	require.NoError(t, err)
	assert.Empty(t, changes)
}

func TestFailedEdgeWritesNoChange(t *testing.T) {
	_, conn := connForTest(t)

	a, err := CreateThing(conn, CreateParams{Title: "A", Type: string(ThingTypeWork)})
	require.NoError(t, err)
	b, err := CreateThing(conn, CreateParams{Title: "B", Type: string(ThingTypeWork)})
	require.NoError(t, err)

	_, err = CreateEdge(conn, a.ID, b.ID, CreateEdgeParams{Type: "child_of"})
	require.NoError(t, err)

	// duplicate — should fail
	_, err = CreateEdge(conn, a.ID, b.ID, CreateEdgeParams{Type: "child_of"})
	require.Error(t, err)

	changes, err := GetChangesForEdge(conn, a.ID, b.ID, "child_of")
	require.NoError(t, err)
	assert.Len(t, changes, 1, "duplicate link must not write a second change row")
}

func TestChangeContextPopulated(t *testing.T) {
	_, conn := connForTest(t)

	thing, err := CreateThing(conn, CreateParams{Title: "X", Type: string(ThingTypeWork)})
	require.NoError(t, err)

	changes, err := GetChangesForThing(conn, thing.ID)
	require.NoError(t, err)
	require.Len(t, changes, 1)
	// Context is best-effort; just assert it's valid JSON and contains hostname
	// (the one signal that always succeeds outside of pathological envs).
	ctx := string(changes[0].Context)
	assert.True(t, json.Valid([]byte(ctx)))
	assert.True(t, strings.Contains(ctx, "hostname"), "expected hostname in context, got: %s", ctx)
}
