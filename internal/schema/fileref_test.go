package schema_test

import (
	"encoding/json"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/michaeldwan/things/internal/schema"
)

// WithoutFileRefs turns every prose field's string-or-{"@file"} oneOf into the
// plain string, however deep it sits, and leaves the source schema alone.
func TestWithoutFileRefsDropsEveryFileRef(t *testing.T) {
	for _, cmd := range []string{"new", "update", "comment", "apply"} {
		t.Run(cmd, func(t *testing.T) {
			c, ok := schema.For(cmd)
			require.True(t, ok)
			before, err := json.Marshal(c.Input)
			require.NoError(t, err)
			require.Contains(t, string(before), `"@file"`, "precondition: the published schema offers file refs")

			stripped, err := json.Marshal(schema.WithoutFileRefs(c.Input))
			require.NoError(t, err)
			assert.NotContains(t, string(stripped), `"@file"`)

			after, err := json.Marshal(c.Input)
			require.NoError(t, err)
			assert.JSONEq(t, string(before), string(after), "the published schema is not modified")
		})
	}
}

func TestWithoutFileRefsLeavesTheStringBranch(t *testing.T) {
	c, ok := schema.For("new")
	require.True(t, ok)
	body := schema.WithoutFileRefs(c.Input)["properties"].(map[string]any)["body"]
	assert.Equal(t, map[string]any{"type": "string"}, body)
}
