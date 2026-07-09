package schema_test

import (
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/michaeldwan/things/internal/db"
	"github.com/michaeldwan/things/internal/schema"
	"github.com/michaeldwan/things/internal/thingserr"
)

func TestValidateAllowsPropertiesKindAndScope(t *testing.T) {
	t.Parallel()

	for _, row := range []struct {
		name  string
		cmd   string
		input any
	}{
		{
			name:  "new properties kind",
			cmd:   "new",
			input: map[string]any{"title": "x", "properties": map[string]any{"kind": "question"}},
		},
		{
			name:  "new properties scope",
			cmd:   "new",
			input: map[string]any{"title": "x", "properties": map[string]any{"scope": "inbox"}},
		},
		{
			name:  "update properties kind",
			cmd:   "update",
			input: map[string]any{"properties": map[string]any{"kind": "question"}},
		},
		{
			name:  "update properties scope",
			cmd:   "update",
			input: map[string]any{"properties": map[string]any{"scope": "inbox"}},
		},
	} {
		t.Run(row.name, func(t *testing.T) {
			t.Parallel()
			require.NoError(t, schema.Validate(row.cmd, row.input))
		})
	}
}

func TestValidateInputErrorMatrix(t *testing.T) {
	t.Parallel()

	rows := []struct {
		name    string
		cmd     string
		input   any
		field   string
		code    string
		message string
	}{
		{
			name:  "new missing title",
			cmd:   "new",
			input: map[string]any{"body": "no title"},
			field: "title",
			code:  "validation",
		},
		{
			name:    "new empty title",
			cmd:     "new",
			input:   map[string]any{"title": ""},
			field:   "title",
			code:    "validation",
			message: "must not be empty",
		},
		{
			name:    "new control character title",
			cmd:     "new",
			input:   map[string]any{"title": "hello\tworld"},
			field:   "title",
			code:    "validation",
			message: "must not contain a control character",
		},
		{
			name:  "new unknown type key",
			cmd:   "new",
			input: map[string]any{"title": "x", "type": "work"},
			field: "type",
			code:  "validation",
		},
		{
			name:    "new subtype whitespace-only",
			cmd:     "new",
			input:   map[string]any{"title": "x", "subtype": "   "},
			field:   "subtype",
			code:    "validation",
			message: "must not be blank",
		},
		{
			name:    "new subtype control character",
			cmd:     "new",
			input:   map[string]any{"title": "x", "subtype": "bad\tsub"},
			field:   "subtype",
			code:    "validation",
			message: "must not contain a control character",
		},
		{
			name:  "new invalid status",
			cmd:   "new",
			input: map[string]any{"title": "x", "status": "bogus"},
			field: "status",
			code:  "validation",
		},
		{
			name:  "new invalid priority",
			cmd:   "new",
			input: map[string]any{"title": "x", "priority": 2},
			field: "priority",
			code:  "validation",
		},
		{
			name:    "new reserved property status",
			cmd:     "new",
			input:   map[string]any{"title": "x", "properties": map[string]any{"status": "done"}},
			field:   "properties.status",
			code:    "validation",
			message: "status is a column, not a property; supply it as a top-level field",
		},
		{
			// db.CreateParams has no omitempty on Outcome/Conditions (see the
			// struct's doc comment), so a zero-value struct marshals them as
			// explicit "" rather than omitting the keys — this hits the
			// gate's blank-string (Pattern) branch, not the absent-key
			// (Required) branch the map-input rows below exercise.
			name:    "new declaration missing outcome and conditions",
			cmd:     "new",
			input:   db.CreateParams{Title: "x", Status: db.StatusPlanned},
			field:   "conditions,outcome",
			code:    "validation",
			message: `must not be blank; required to enter status "planned"`,
		},
		{
			name:    "new declaration missing conditions",
			cmd:     "new",
			input:   map[string]any{"title": "x", "status": "planned", "outcome": "ship it"},
			field:   "conditions",
			code:    "validation",
			message: `required to enter status "planned"`,
		},
		{
			name:    "new declaration missing outcome",
			cmd:     "new",
			input:   map[string]any{"title": "x", "status": "planned", "conditions": "merged"},
			field:   "outcome",
			code:    "validation",
			message: `required to enter status "planned"`,
		},
		{
			name:    "new declaration blank conditions",
			cmd:     "new",
			input:   map[string]any{"title": "x", "status": "planned", "outcome": "ship it", "conditions": "   "},
			field:   "conditions",
			code:    "validation",
			message: `must not be blank; required to enter status "planned"`,
		},
		{
			name:    "new terminal missing message",
			cmd:     "new",
			input:   map[string]any{"title": "x", "status": "done"},
			field:   "message",
			code:    "validation",
			message: `required for terminal status "done"`,
		},
		{
			name:    "new terminal blank message",
			cmd:     "new",
			input:   map[string]any{"title": "x", "status": "done", "message": "   "},
			field:   "message",
			code:    "validation",
			message: `must not be blank; required for terminal status "done"`,
		},
		{
			name:    "update empty title",
			cmd:     "update",
			input:   map[string]any{"title": ""},
			field:   "title",
			code:    "validation",
			message: "must not be empty",
		},
		{
			name:    "update control character title",
			cmd:     "update",
			input:   map[string]any{"title": "bad\nline"},
			field:   "title",
			code:    "validation",
			message: "must not contain a control character",
		},
		{
			name:    "update subtype whitespace-only",
			cmd:     "update",
			input:   map[string]any{"subtype": "   "},
			field:   "subtype",
			code:    "validation",
			message: "must not be blank",
		},
		{
			name:    "update subtype control character",
			cmd:     "update",
			input:   map[string]any{"subtype": "bad\tsub"},
			field:   "subtype",
			code:    "validation",
			message: "must not contain a control character",
		},
		{
			name:  "update invalid status",
			cmd:   "update",
			input: map[string]any{"status": "bogus"},
			field: "status",
			code:  "validation",
		},
		{
			name:  "update unknown type key",
			cmd:   "update",
			input: map[string]any{"type": "work"},
			field: "type",
			code:  "validation",
		},
		{
			name:  "update invalid priority",
			cmd:   "update",
			input: map[string]any{"priority": 2},
			field: "priority",
			code:  "validation",
		},
		{
			name:  "update reserved property title",
			cmd:   "update",
			input: map[string]any{"properties": map[string]any{"title": "shadow"}},
			field: "properties.title",
			code:  "validation",
		},
		{
			name:    "update reserved property status",
			cmd:     "update",
			input:   map[string]any{"properties": map[string]any{"status": "done"}},
			field:   "properties.status",
			code:    "validation",
			message: "status is a column, not a property; supply it as a top-level field",
		},
		{
			name:  "link missing type",
			cmd:   "link",
			input: map[string]any{"source": "a", "target": "b"},
			field: "type",
			code:  "validation",
		},
		{
			name:  "unlink invalid type",
			cmd:   "unlink",
			input: map[string]any{"source": "a", "target": "b", "type": "not_an_edge_type"},
			field: "type",
			code:  "validation",
		},
	}

	for _, row := range rows {
		t.Run(row.name, func(t *testing.T) {
			t.Parallel()

			err := schema.Validate(row.cmd, row.input)
			require.Error(t, err)

			var ve *thingserr.ValidationError
			require.ErrorAs(t, err, &ve)
			assert.Equal(t, row.field, ve.Field)
			assert.Equal(t, row.code, ve.ErrorCode())
			if row.message != "" {
				assert.Equal(t, row.message, ve.Message)
			}
		})
	}
}
