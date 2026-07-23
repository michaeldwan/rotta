package schema_test

import (
	"fmt"
	"os"
	"testing"

	"github.com/gkampitakis/go-snaps/snaps"
	"github.com/stretchr/testify/require"

	"github.com/michaeldwan/things/internal/schema"
)

// TestMain wires go-snaps' obsolete-snapshot detection: after every test in
// the package has run, Clean reports (and, under UPDATE_SNAPS=true, removes)
// any .snap entry no longer written by a MatchJSON call — go-snaps' documented
// TestMain shape.
func TestMain(m *testing.M) {
	v := m.Run()

	dirty, err := snaps.Clean(m)
	if err != nil {
		fmt.Println("error cleaning snaps:", err)
		os.Exit(1)
	}
	if dirty {
		fmt.Println("obsolete snapshots found — rerun with UPDATE_SNAPS=clean to remove them")
		os.Exit(1)
	}

	os.Exit(v)
}

// TestMutationInputSchemasSnapshot pins every reflected mutation input schema's
// published shape — invopop's own conventions (property ordering,
// oneOf/allOf nesting) rather than the old hand-written map's — so a future
// reflection-library upgrade or Reflector option change that silently reshapes
// the output is caught here.
//
// Regenerate after an intentional shape change:
// UPDATE_SNAPS=true go test ./internal/schema/ -run TestMutationInputSchemasSnapshot
func TestMutationInputSchemasSnapshot(t *testing.T) {
	for _, cmd := range []string{"new", "update", "delete", "link", "unlink", "apply"} {
		t.Run(cmd, func(t *testing.T) {
			c, ok := schema.For(cmd)
			require.True(t, ok)
			require.NotNil(t, c.Input)

			snaps.MatchJSON(t, c.Input)
		})
	}
}

// TestMutationOutputSchemasSnapshot pins every mutation command's published
// output schema document — the shape `things schema <command>` emits for
// "output", not the response `things` returns at runtime. Without this, a
// narrowing edit to an output schema (schema.go's thingResultOutput/edgeOutput
// builders) has no snapshot to show up in a diff; only input schemas were
// covered before. cmd/things/schema_output_test.go separately validates
// mutation *outputs* against these documents — this test snapshots the
// documents themselves.
//
// Regenerate after an intentional shape change:
// UPDATE_SNAPS=true go test ./internal/schema/ -run TestMutationOutputSchemasSnapshot
func TestMutationOutputSchemasSnapshot(t *testing.T) {
	for _, cmd := range []string{"new", "update", "delete", "link", "unlink", "apply"} {
		t.Run(cmd, func(t *testing.T) {
			c, ok := schema.For(cmd)
			require.True(t, ok)
			require.NotNil(t, c.Output)

			snaps.MatchJSON(t, c.Output)
		})
	}
}
