package main

import (
	"encoding/json"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/michaeldwan/things/internal/db"
)

// db.EffectsFromClosure flattens a ClosureOutcome into one ordered effects
// list: cancel-cascade descendants, preserved boundaries, then
// addressed-evidence auto-closes. An outcome with no cascade yields no
// effects. Exercised here (not just in internal/db) because opResult and
// emitOpResult are this package's consumers of the shape.
func TestEffectsFromClosure(t *testing.T) {
	t.Run("empty outcome yields no effects", func(t *testing.T) {
		assert.Empty(t, db.EffectsFromClosure(db.ClosureOutcome{}))
	})

	t.Run("orders descendants, boundaries, then resolutions", func(t *testing.T) {
		out := db.ClosureOutcome{
			CascadedDescendants:          []db.ClosureDescendant{{ID: "c1", Title: "child", Status: db.StatusCanceled}},
			PreservedBoundaryDescendants: []db.ClosureDescendant{{ID: "b1", Title: "boundary", Status: db.StatusObserved}},
			Cascaded:                     []db.CascadedResolution{{ID: "e1", Status: db.StatusDone, Reason: "addressed by x"}},
		}
		effects := db.EffectsFromClosure(out)
		require.Len(t, effects, 3)
		assert.Equal(t, "cascaded_descendant", effects[0].Relation)
		assert.Equal(t, "preserved_boundary", effects[1].Relation)
		assert.Equal(t, "resolved_evidence", effects[2].Relation)
	})
}

// A resolved_evidence effect carries the evidence's id/status and lifts the
// reason to the Effect level; its record has no title key at all, so it can
// never emit the "title":"" wart that reusing db.ClosureDescendant would.
func TestResolvedEvidenceEffectHasNoTitle(t *testing.T) {
	effects := db.EffectsFromResolutions([]db.CascadedResolution{{ID: "e1", Status: db.StatusDone, Reason: "addressed by x"}})
	require.Len(t, effects, 1)
	assert.Equal(t, "resolved_evidence", effects[0].Relation)
	assert.Equal(t, "addressed by x", effects[0].Reason)

	raw, err := json.Marshal(effects[0])
	require.NoError(t, err)
	assert.JSONEq(t, `{"record":{"id":"e1","status":"done"},"relation":"resolved_evidence","reason":"addressed by x"}`, string(raw))
	assert.NotContains(t, string(raw), `"title"`)
}

// No resolution means no effect (and no empty entry), so a link or update that
// closes nothing carries an empty list, which emitResult drops entirely.
func TestEffectsFromResolutionsEmpty(t *testing.T) {
	assert.Empty(t, db.EffectsFromResolutions(nil))
}
