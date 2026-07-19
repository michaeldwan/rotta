package main

import (
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/michaeldwan/things/internal/db"
)

// db.EffectsFromClosure flattens a ClosureOutcome into one ordered effects
// list: cancel-cascade descendants, then preserved boundaries. An outcome with
// no cascade yields no effects. Exercised here (not just in internal/db)
// because opResult and emitOpResult are this package's consumers of the shape.
func TestEffectsFromClosure(t *testing.T) {
	t.Run("empty outcome yields no effects", func(t *testing.T) {
		assert.Empty(t, db.EffectsFromClosure(db.ClosureOutcome{}))
	})

	t.Run("orders descendants, then boundaries", func(t *testing.T) {
		out := db.ClosureOutcome{
			CascadedDescendants:          []db.ClosureDescendant{{ID: "c1", Title: "child", Status: db.StatusCanceled}},
			PreservedBoundaryDescendants: []db.ClosureDescendant{{ID: "b1", Title: "boundary", Status: db.StatusObserved}},
		}
		effects := db.EffectsFromClosure(out)
		require.Len(t, effects, 2)
		assert.Equal(t, "cascaded_descendant", effects[0].Relation)
		assert.Equal(t, "preserved_boundary", effects[1].Relation)
	})
}

// An edge mutation produces no secondary effect, so wrapResult hands the bare
// db.Edge to the encoder rather than a wrapper carrying an always-empty
// "effects" key. Only thing mutations cascade.
func TestWrapResultEdgeIsUnwrapped(t *testing.T) {
	edge := db.Edge{SourceID: "a", TargetID: "b", Type: db.EdgeTypeBlocks}
	wrapped, err := wrapResult(edge, nil)
	require.NoError(t, err)
	assert.Equal(t, edge, wrapped)
}
