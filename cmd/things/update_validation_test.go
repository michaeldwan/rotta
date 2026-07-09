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

func TestApplyUpdateMergedGateFieldOrderMatchesCreate(t *testing.T) {
	conn := testConn(t)
	a := newApplier(conn)

	_, createErr := a.applyNew(applyNewOp{CreateParams: db.CreateParams{Title: "x", Status: db.StatusPlanned}})
	createField := validationField(t, createErr)

	thing, err := db.CreateThing(conn, db.CreateParams{Title: "x"})
	require.NoError(t, err)
	raw := json.RawMessage(`{"id":"` + thing.ID + `","status":"planned"}`)
	var update applyUpdateOp
	require.NoError(t, strictDecode(raw, &update))
	_, updateErr := a.applyUpdate(update, raw)
	updateField := validationField(t, updateErr)

	assert.Equal(t, createField, updateField)
	assert.Contains(t, createField, "conditions")
	assert.Contains(t, createField, "outcome")
}

func TestApplyUpdateNullSemantics(t *testing.T) {
	conn := testConn(t)
	a := newApplier(conn)
	thing, err := db.CreateThing(conn, db.CreateParams{
		Title:      "nullable fields",
		Body:       db.NewProseLiteral("body"),
		Subtype:    "issue",
		Outcome:    db.NewProseLiteral("outcome"),
		Conditions: db.NewProseLiteral("conditions"),
		Properties: map[string]json.RawMessage{
			"area":  json.RawMessage(`"cli"`),
			"title": json.RawMessage(`"legacy shadow"`),
		},
	})
	require.NoError(t, err)

	raw := json.RawMessage(`{"id":"` + thing.ID + `","body":null,"subtype":null,"outcome":null,"conditions":null,"properties":{"area":null,"title":null}}`)
	var update applyUpdateOp
	require.NoError(t, strictDecode(raw, &update))
	_, err = a.applyUpdate(update, raw)
	require.NoError(t, err)

	got, err := db.GetThing(conn, thing.ID)
	require.NoError(t, err)
	assert.Empty(t, got.Body)
	assert.Empty(t, got.Subtype)
	assert.Empty(t, got.Outcome)
	assert.Empty(t, got.Conditions)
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

func TestApplyUpdateGrandfathersLegacyUndeclaredRowOnUnrelatedEdit(t *testing.T) {
	conn := testConn(t)
	a := newApplier(conn)
	thing, err := db.CreateThing(conn, db.CreateParams{
		Title:   "legacy planned row",
		Status:  db.StatusPlanned,
		Outcome: db.NewProseLiteral("outcome exists"),
	})
	require.NoError(t, err)

	priority := 1
	raw := json.RawMessage(`{"id":"` + thing.ID + `","priority":1}`)
	var update applyUpdateOp
	require.NoError(t, strictDecode(raw, &update))
	_, err = a.applyUpdate(update, raw)
	require.NoError(t, err)

	got, err := db.GetThing(conn, thing.ID)
	require.NoError(t, err)
	assert.Equal(t, priority, got.Priority)
}

func TestApplyUpdateLegacyUndeclaredRowValidatesStatusAndDeclarationPatches(t *testing.T) {
	conn := testConn(t)
	a := newApplier(conn)
	thing, err := db.CreateThing(conn, db.CreateParams{
		Title:   "legacy planned row",
		Status:  db.StatusPlanned,
		Outcome: db.NewProseLiteral("outcome exists"),
	})
	require.NoError(t, err)

	for _, tc := range []struct {
		name  string
		raw   string
		field string
	}{
		{name: "status reassertion", raw: `{"status":"planned"}`, field: "conditions"},
		{name: "outcome edit", raw: `{"outcome":"new outcome"}`, field: "conditions"},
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

func TestApplyUpdateTerminalDeclarationEditDoesNotNeedFreshMessage(t *testing.T) {
	conn := testConn(t)
	a := newApplier(conn)
	thing, err := db.CreateThing(conn, db.CreateParams{
		Title:      "already done",
		Status:     db.StatusDone,
		Outcome:    db.NewProseLiteral("old outcome"),
		Conditions: db.NewProseLiteral("verified"),
		Message:    "accepted",
	})
	require.NoError(t, err)

	raw := json.RawMessage(`{"id":"` + thing.ID + `","outcome":"new outcome"}`)
	var update applyUpdateOp
	require.NoError(t, strictDecode(raw, &update))
	_, err = a.applyUpdate(update, raw)
	require.NoError(t, err)

	got, err := db.GetThing(conn, thing.ID)
	require.NoError(t, err)
	assert.Equal(t, "new outcome", got.Outcome)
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
