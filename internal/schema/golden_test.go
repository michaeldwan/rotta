package schema_test

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/michaeldwan/things/internal/schema"
)

// TestMutationInputSchemasGolden pins every reflected mutation input schema's
// published shape — invopop's own conventions (property ordering,
// oneOf/allOf nesting) rather than the old hand-written map's — so a future
// reflection-library upgrade or Reflector option change that silently reshapes
// the output is caught here.
//
// Regenerate after an intentional shape change:
// UPDATE_GOLDEN=1 go test ./internal/schema/ -run TestMutationInputSchemasGolden
func TestMutationInputSchemasGolden(t *testing.T) {
	for _, cmd := range []string{"new", "update", "delete", "link", "unlink", "apply"} {
		t.Run(cmd, func(t *testing.T) {
			c, ok := schema.For(cmd)
			require.True(t, ok)
			require.NotNil(t, c.Input)

			got, err := json.MarshalIndent(c.Input, "", "  ")
			require.NoError(t, err)
			got = append(got, '\n')

			path := filepath.Join("testdata", cmd+"_input.golden.json")
			if os.Getenv("UPDATE_GOLDEN") != "" {
				require.NoError(t, os.WriteFile(path, got, 0o644))
				return
			}

			want, err := os.ReadFile(path)
			require.NoError(t, err, "golden file missing — run with UPDATE_GOLDEN=1 to create it")
			require.JSONEq(t, string(want), string(got))
		})
	}
}
