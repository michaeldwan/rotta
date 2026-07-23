package schema_test

import (
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/michaeldwan/things/internal/db"
	"github.com/michaeldwan/things/internal/schema"
	"github.com/michaeldwan/things/internal/thingserr"
)

// TestValidateMapsEnumViolation pins the {field,code,detail} mapping for a
// plain enum violation: InstanceLocation -> field, the constant "validation"
// -> code (via thingserr.ValidationError.ErrorCode), the rendered
// ErrorKind -> detail.message.
func TestValidateMapsEnumViolation(t *testing.T) {
	err := schema.Validate("new", db.CreateParams{Title: "x", Status: "bogus"})
	require.Error(t, err)

	var ve *thingserr.ValidationError
	require.ErrorAs(t, err, &ve)
	assert.Equal(t, "status", ve.Field)
	assert.Equal(t, "validation", ve.ErrorCode())
	assert.Equal(t, map[string]any{
		"field":   "status",
		"message": ve.Message,
	}, ve.ErrorDetail())
	assert.Contains(t, ve.Message, "open")
}

// TestValidateMapsGateViolation pins the sibling-failure mapping on a single
// goal declaration with both outcome and verification blank: both fields
// surface, not just one — sibling pattern failures under the same array item
// must all be named, not collapse to a single leaf (regression:
// mapValidationError used to pick one via slices.MinFunc and silently drop the
// other). Fields are sorted, so "outcome" (alphabetically first) leads
// "verification".
func TestValidateMapsGateViolation(t *testing.T) {
	err := schema.Validate("new", db.CreateParams{Title: "x", Goals: []db.GoalDeclaration{{Outcome: "", Verification: ""}}})
	require.Error(t, err)

	var ve *thingserr.ValidationError
	require.ErrorAs(t, err, &ve)
	assert.Equal(t, "goals.0.outcome,goals.0.verification", ve.Field)
	assert.Equal(t, "validation", ve.ErrorCode())
	assert.Equal(t, map[string]any{
		"field":   "goals.0.outcome,goals.0.verification",
		"message": ve.Message,
	}, ve.ErrorDetail())
}

// TestValidateMapsMissingRequiredGate pins the Required-kind special case
// (internal/schema/validate.go's mapValidationError): when a gate's required
// property is genuinely absent from the marshaled instance (not merely
// blank), field names it directly rather than the containing object.
func TestValidateMapsMissingRequiredGate(t *testing.T) {
	err := schema.Validate("new", db.CreateParams{Title: "x", Status: "done"})
	require.Error(t, err)

	var ve *thingserr.ValidationError
	require.ErrorAs(t, err, &ve)
	assert.Equal(t, "message", ve.Field)
	assert.Equal(t, "validation", ve.ErrorCode())
}

func TestValidateRawPreservesExplicitNullIntent(t *testing.T) {
	require.NoError(t, schema.ValidateRaw("new", []byte(`{"title":"x"}`)))

	err := schema.ValidateRaw("new", []byte(`{"title":"x","status":null}`))
	require.Error(t, err)

	var ve *thingserr.ValidationError
	require.ErrorAs(t, err, &ve)
	assert.Equal(t, "status", ve.Field)
	assert.Equal(t, "validation", ve.ErrorCode())

	err = schema.ValidateRaw("new", []byte(`{"title":"x","type":null}`))
	require.Error(t, err)
	require.ErrorAs(t, err, &ve)
	assert.Equal(t, "type", ve.Field)
}

func TestValidateRawCommentDeclarationIsRemoveOnly(t *testing.T) {
	valid := []struct {
		name string
		cmd  string
		raw  string
	}{
		{
			name: "update",
			cmd:  "update",
			raw:  `{"comments":[{"id":"comment","remove":true}]}`,
		},
		{
			name: "apply update",
			cmd:  "apply",
			raw:  `{"op":"update","id":"thing","comments":[{"id":"comment","remove":true}]}`,
		},
	}
	for _, tc := range valid {
		t.Run(tc.name+" accepts remove true", func(t *testing.T) {
			require.NoError(t, schema.ValidateRaw(tc.cmd, []byte(tc.raw)))
		})
	}

	invalid := []struct {
		name string
		raw  string
	}{
		{name: "empty declaration", raw: `{}`},
		{name: "id only", raw: `{"id":"comment"}`},
		{name: "remove false", raw: `{"id":"comment","remove":false}`},
	}
	for _, tc := range valid {
		for _, declaration := range invalid {
			t.Run(tc.name+" rejects "+declaration.name, func(t *testing.T) {
				raw := `{"comments":[` + declaration.raw + `]}`
				if tc.cmd == "apply" {
					raw = `{"op":"update","id":"thing",` + raw[1:]
				}

				err := schema.ValidateRaw(tc.cmd, []byte(raw))
				require.Error(t, err)
				var ve *thingserr.ValidationError
				require.ErrorAs(t, err, &ve)
				assert.Equal(t, "validation", ve.ErrorCode())
			})
		}
	}
}

func TestValidateRawUpdatePatchNullSemantics(t *testing.T) {
	for _, field := range []string{"body", "subtype"} {
		t.Run(field+" top-level null clear", func(t *testing.T) {
			require.NoError(t, schema.ValidateRaw("update", []byte(`{"`+field+`":null}`)))
		})
	}

	require.NoError(t, schema.ValidateRaw("update", []byte(`{"properties":{"area":null,"status":null}}`)))

	for _, tc := range []struct {
		name  string
		raw   string
		field string
	}{
		{name: "id", raw: `{"id":null}`, field: "id"},
		{name: "title", raw: `{"title":null}`, field: "title"},
		{name: "status", raw: `{"status":null}`, field: "status"},
		// type sits beside subtype on the row but is not clearable: subtype's
		// null clears the label, type's null is rejected.
		{name: "type", raw: `{"type":null}`, field: "type"},
		{name: "priority", raw: `{"priority":null}`, field: "priority"},
		{name: "message", raw: `{"message":null}`, field: "message"},
		{name: "properties", raw: `{"properties":null}`, field: "properties"},
		{name: "reserved property non-null", raw: `{"properties":{"status":"done"}}`, field: "properties.status"},
	} {
		t.Run(tc.name+" null rejected", func(t *testing.T) {
			err := schema.ValidateRaw("update", []byte(tc.raw))
			require.Error(t, err)

			var ve *thingserr.ValidationError
			require.ErrorAs(t, err, &ve)
			assert.Equal(t, tc.field, ve.Field)
			assert.Equal(t, "validation", ve.ErrorCode())
		})
	}
}
