package main

import (
	"encoding/json"
	"strings"
	"testing"

	"github.com/michaeldwan/things/internal/db"
	"github.com/michaeldwan/things/internal/thingserr"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestApplyUpdateValidatesMergedDocument(t *testing.T) {
	conn := testConn(t)
	a := newApplier(conn)
	thing, err := db.CreateThing(conn, db.CreateParams{Title: "original"})
	require.NoError(t, err)

	_, err = a.applyNew(applyNewOp{CreateParams: db.CreateParams{Title: ""}})
	assertValidationField(t, err, "title")

	raw := json.RawMessage(`{"id":"` + thing.ID + `","title":""}`)
	var update applyUpdateOp
	require.NoError(t, strictDecode(raw, &update))
	_, err = a.applyUpdate(update, raw)
	assertValidationField(t, err, "title")

	got, err := db.GetThing(conn, thing.ID)
	require.NoError(t, err)
	assert.Equal(t, "original", got.Title, "a rejected empty-title update must not blank the stored title")
}

// TestApplyRejectsRetiredStatuses pins that the retired authored states —
// planned and submitted, collapsed into the live disposition by migration 031
// — are rejected on both create and update with an error naming the status
// field, through the same schema validation both write paths share.
func TestApplyRejectsRetiredStatuses(t *testing.T) {
	conn := testConn(t)
	a := newApplier(conn)
	thing, err := db.CreateThing(conn, db.CreateParams{Title: "x"})
	require.NoError(t, err)

	for _, retired := range []string{"planned", "submitted"} {
		t.Run(retired, func(t *testing.T) {
			_, createErr := a.applyNew(applyNewOp{CreateParams: db.CreateParams{Title: "x", Status: db.Status(retired)}})
			assertValidationField(t, createErr, "status")

			raw := json.RawMessage(`{"id":"` + thing.ID + `","status":"` + retired + `"}`)
			var update applyUpdateOp
			require.NoError(t, strictDecode(raw, &update))
			_, updateErr := a.applyUpdate(update, raw)
			assertValidationField(t, updateErr, "status")

			got, err := db.GetThing(conn, thing.ID)
			require.NoError(t, err)
			assert.Equal(t, db.StatusOpen, got.Status, "a rejected retired status must not land")
		})
	}
}

func TestApplyUpdateNullSemantics(t *testing.T) {
	conn := testConn(t)
	a := newApplier(conn)
	thing, err := db.CreateThing(conn, db.CreateParams{
		Title:   "nullable fields",
		Body:    db.NewProseLiteral("body"),
		Subtype: "issue",
		Properties: map[string]json.RawMessage{
			"area":  json.RawMessage(`"cli"`),
			"title": json.RawMessage(`"legacy shadow"`),
		},
	})
	require.NoError(t, err)

	raw := json.RawMessage(`{"id":"` + thing.ID + `","body":null,"subtype":null,"properties":{"area":null,"title":null}}`)
	var update applyUpdateOp
	require.NoError(t, strictDecode(raw, &update))
	_, err = a.applyUpdate(update, raw)
	require.NoError(t, err)

	got, err := db.GetThing(conn, thing.ID)
	require.NoError(t, err)
	assert.Empty(t, got.Body)
	assert.Empty(t, got.Subtype)
	assert.Empty(t, got.Properties)

	for _, tc := range []struct {
		field string
		raw   string
	}{
		{field: "title", raw: `{"title":null}`},
		{field: "status", raw: `{"status":null}`},
		{field: "priority", raw: `{"priority":null}`},
		{field: "message", raw: `{"message":null}`},
		{field: "properties", raw: `{"properties":null}`},
	} {
		t.Run(tc.field, func(t *testing.T) {
			raw := json.RawMessage(`{"id":"` + thing.ID + `",` + strings.TrimPrefix(tc.raw, "{"))
			var update applyUpdateOp
			require.NoError(t, strictDecode(raw, &update))
			_, err := a.applyUpdate(update, raw)
			assertValidationField(t, err, tc.field)
		})
	}
}

func TestApplyUpdateRequiredFieldEmptyValues(t *testing.T) {
	conn := testConn(t)
	a := newApplier(conn)
	thing, err := db.CreateThing(conn, db.CreateParams{Title: "required"})
	require.NoError(t, err)

	for _, tc := range []struct {
		name  string
		field string
		raw   string
	}{
		{name: "title", field: "title", raw: `{"title":""}`},
		{name: "status", field: "status", raw: `{"status":""}`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			raw := json.RawMessage(`{"id":"` + thing.ID + `",` + strings.TrimPrefix(tc.raw, "{"))
			var update applyUpdateOp
			require.NoError(t, strictDecode(raw, &update))
			_, err := a.applyUpdate(update, raw)
			assertValidationField(t, err, tc.field)
		})
	}
}

func TestApplyUpdateReservedPropertyLegacyCleanup(t *testing.T) {
	conn := testConn(t)
	a := newApplier(conn)
	thing, err := db.CreateThing(conn, db.CreateParams{
		Title: "legacy reserved property",
		Properties: map[string]json.RawMessage{
			"area":  json.RawMessage(`"cli"`),
			"title": json.RawMessage(`"legacy shadow"`),
		},
	})
	require.NoError(t, err)

	priorityRaw := json.RawMessage(`{"id":"` + thing.ID + `","priority":1}`)
	var priorityUpdate applyUpdateOp
	require.NoError(t, strictDecode(priorityRaw, &priorityUpdate))
	_, err = a.applyUpdate(priorityUpdate, priorityRaw)
	require.NoError(t, err, "unrelated edits must not revalidate stored reserved properties")

	deleteRaw := json.RawMessage(`{"id":"` + thing.ID + `","properties":{"title":null}}`)
	var deleteUpdate applyUpdateOp
	require.NoError(t, strictDecode(deleteRaw, &deleteUpdate))
	_, err = a.applyUpdate(deleteUpdate, deleteRaw)
	require.NoError(t, err)
	got, err := db.GetThing(conn, thing.ID)
	require.NoError(t, err)
	assert.NotContains(t, got.Properties, "title")
	assert.Contains(t, got.Properties, "area")

	writeRaw := json.RawMessage(`{"id":"` + thing.ID + `","properties":{"title":"new shadow"}}`)
	var writeUpdate applyUpdateOp
	require.NoError(t, strictDecode(writeRaw, &writeUpdate))
	_, err = a.applyUpdate(writeUpdate, writeRaw)
	assertValidationField(t, err, "properties.title")
	assert.Contains(t, err.Error(), "title is a column, not a property")
}

func assertValidationField(t *testing.T, err error, field string) {
	t.Helper()
	assert.Equal(t, field, validationField(t, err))
}

func validationField(t *testing.T, err error) string {
	t.Helper()
	var ve *thingserr.ValidationError
	require.ErrorAs(t, err, &ve)
	return ve.Field
}
