package main

import (
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/michaeldwan/things/internal/db"
)

// db.EffectsFromClosure flattens a ClosureOutcome into one ordered effects
// list: reparented notes, then cancel-cascade descendants, then preserved
// boundaries — the order the transaction produced them. An outcome with none
// yields no effects. Exercised here (not just in internal/db) because opResult
// and emitOpResult are this package's consumers of the shape.
func TestEffectsFromClosure(t *testing.T) {
	t.Run("empty outcome yields no effects", func(t *testing.T) {
		assert.Empty(t, db.EffectsFromClosure(db.ClosureOutcome{}))
	})

	t.Run("orders reparented notes, descendants, then boundaries", func(t *testing.T) {
		out := db.ClosureOutcome{
			ReparentedNotes: []db.ReparentedNote{{
				ClosureDescendant: db.ClosureDescendant{ID: "n1", Title: "note", Status: db.StatusOpen, Type: db.TypeNote},
				RemovedParents:    []string{"p1"},
				LinkedTo:          "d1",
			}},
			CascadedDescendants:          []db.ClosureDescendant{{ID: "c1", Title: "child", Status: db.StatusCanceled}},
			PreservedBoundaryDescendants: []db.ClosureDescendant{{ID: "b1", Title: "boundary", Status: db.StatusOpen}},
		}
		effects := db.EffectsFromClosure(out)
		require.Len(t, effects, 3)
		assert.Equal(t, "reparented_note", effects[0].Relation)
		assert.Equal(t, "cascaded_descendant", effects[1].Relation)
		assert.Equal(t, "preserved_boundary", effects[2].Relation)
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
