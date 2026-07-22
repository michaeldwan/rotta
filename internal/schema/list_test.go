package schema_test

import (
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/michaeldwan/things/internal/schema"
)

func TestListSchemaPublishesTrueOnlyStaleFilter(t *testing.T) {
	cmd, ok := schema.For("list")
	require.True(t, ok)
	require.NotNil(t, cmd.Input)

	properties, ok := cmd.Input["properties"].(map[string]any)
	require.True(t, ok)
	stale, ok := properties["stale"].(map[string]any)
	require.True(t, ok, "list filter schema must publish stale")
	assert.Equal(t, "boolean", stale["type"])
	assert.Contains(t, cmd.Input["description"], "stale:true keeps only live things untouched for more than 14 days.")

	assert.NoError(t, schema.ValidateRaw("list", []byte(`{"stale":true}`)))
}
