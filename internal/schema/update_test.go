package schema

import (
	"encoding/json"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/michaeldwan/things/internal/db"
)

// White-box (package schema, not schema_test): mergeUpdateDocument,
// patchRequiresMergedStatus, and mergePropertiesForValidation are unexported
// and otherwise only exercised indirectly through DB-backed integration
// tests (cmd/things/update_validation_test.go, internal/web/web_test.go).
// These pin the merge/gate-scoping decisions directly against the pure
// functions, without a database.

func TestMergeUpdateDocument(t *testing.T) {
	t.Parallel()

	before := db.Thing{
		ID:         "x",
		Title:      "before title",
		Body:       "before body",
		Status:     db.StatusObserved,
		Type:       db.ThingTypeWork,
		Subtype:    "idea",
		Outcome:    "before outcome",
		Conditions: "before conditions",
		Priority:   1,
		Scopes:     []string{"inbox"},
	}

	t.Run("empty patch keeps every stored value", func(t *testing.T) {
		t.Parallel()
		merged := mergeUpdateDocument(before, db.UpdateParams{})
		assert.Equal(t, "before title", merged["title"])
		assert.Equal(t, "before body", merged["body"])
		assert.Equal(t, "before outcome", merged["outcome"])
		assert.Equal(t, "before conditions", merged["conditions"])
		assert.Equal(t, 1, merged["priority"])
		assert.Equal(t, []string{"inbox"}, merged["scopes"])
		// subtype only enters the merged doc when non-empty or the patch
		// touched it; before.Subtype is non-empty here, so it's included.
		assert.Equal(t, "idea", merged["subtype"])
	})

	t.Run("patch overrides only the fields it sets", func(t *testing.T) {
		t.Parallel()
		newTitle := "after title"
		merged := mergeUpdateDocument(before, db.UpdateParams{Title: &newTitle})
		assert.Equal(t, "after title", merged["title"])
		assert.Equal(t, "before body", merged["body"], "unrelated field must keep the stored value")
		assert.Equal(t, "before outcome", merged["outcome"])
	})

	t.Run("subtype omitted from the merged doc when stored and patched both empty", func(t *testing.T) {
		t.Parallel()
		bare := db.Thing{ID: "x", Title: "t", Status: db.StatusObserved, Type: db.ThingTypeWork}
		merged := mergeUpdateDocument(bare, db.UpdateParams{})
		_, present := merged["subtype"]
		assert.False(t, present, "an always-empty subtype should not force the key into the merged doc")
	})

	t.Run("subtype present when the patch sets it, even to empty", func(t *testing.T) {
		t.Parallel()
		bare := db.Thing{ID: "x", Title: "t", Status: db.StatusObserved, Type: db.ThingTypeWork}
		empty := ""
		merged := mergeUpdateDocument(bare, db.UpdateParams{Subtype: &empty})
		v, present := merged["subtype"]
		assert.True(t, present, "an explicit patch to subtype must appear even if the value is empty")
		assert.Equal(t, "", v)
	})

	t.Run("scopes omitted from the merged doc when the stored row has none", func(t *testing.T) {
		t.Parallel()
		bare := db.Thing{ID: "x", Title: "t", Status: db.StatusObserved, Type: db.ThingTypeWork}
		merged := mergeUpdateDocument(bare, db.UpdateParams{})
		_, present := merged["scopes"]
		assert.False(t, present)
	})

	t.Run("message present only when the patch supplies one", func(t *testing.T) {
		t.Parallel()
		merged := mergeUpdateDocument(before, db.UpdateParams{})
		_, present := merged["message"]
		assert.False(t, present, "an update patch with no message must not force the terminal-message field into the merged doc")

		withMessage := mergeUpdateDocument(before, db.UpdateParams{Message: "closing it out"})
		assert.Equal(t, "closing it out", withMessage["message"])
	})

	t.Run("status entering the merged doc is gated by patchRequiresMergedStatus", func(t *testing.T) {
		t.Parallel()
		observed := db.Thing{ID: "x", Title: "t", Status: db.StatusObserved, Type: db.ThingTypeWork}
		merged := mergeUpdateDocument(observed, db.UpdateParams{})
		_, present := merged["status"]
		assert.False(t, present, "an unrelated patch on a status that doesn't require declarations must not pull status in")

		planned := db.Thing{ID: "x", Title: "t", Status: db.StatusPlanned, Type: db.ThingTypeWork}
		newOutcome := db.NewProseLiteral("ship it")
		mergedPlanned := mergeUpdateDocument(planned, db.UpdateParams{Outcome: &newOutcome})
		v, present := mergedPlanned["status"]
		assert.True(t, present, "a declaration-field patch on a status requiring declaration must pull status in")
		assert.Equal(t, db.StatusPlanned, v)
	})
}

func TestPatchRequiresMergedStatus(t *testing.T) {
	t.Parallel()

	newOutcome := db.NewProseLiteral("ship it")
	newConditions := db.NewProseLiteral("merged")
	newStatus := db.StatusActive
	newPriority := 1

	tests := []struct {
		name   string
		status db.Status
		patch  db.UpdateParams
		want   bool
	}{
		{"status-only patch always requires merged status", db.StatusObserved, db.UpdateParams{Status: &newStatus}, true},
		{"unrelated patch on a non-declaration status", db.StatusObserved, db.UpdateParams{Outcome: &newOutcome}, false},
		{"outcome patch on a status requiring declaration", db.StatusPlanned, db.UpdateParams{Outcome: &newOutcome}, true},
		{"conditions patch on a status requiring declaration", db.StatusActive, db.UpdateParams{Conditions: &newConditions}, true},
		{"unrelated patch on a status requiring declaration", db.StatusPlanned, db.UpdateParams{Priority: &newPriority}, false},
		{"no patch fields set", db.StatusPlanned, db.UpdateParams{}, false},
		{"outcome patch on a terminal status", db.StatusDone, db.UpdateParams{Outcome: &newOutcome}, false},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			t.Parallel()
			assert.Equal(t, tt.want, patchRequiresMergedStatus(tt.status, tt.patch))
		})
	}
}

func TestMergePropertiesForValidation(t *testing.T) {
	t.Parallel()

	raw := func(v string) json.RawMessage { return json.RawMessage(v) }

	t.Run("nil before and nil patch yields nil", func(t *testing.T) {
		t.Parallel()
		assert.Nil(t, mergePropertiesForValidation(nil, nil))
	})

	t.Run("a reserved stored key is dropped even when the patch doesn't touch it", func(t *testing.T) {
		t.Parallel()
		before := map[string]json.RawMessage{"status": raw(`"legacy"`), "kept": raw(`"value"`)}
		out := mergePropertiesForValidation(before, nil)
		require.Contains(t, out, "kept")
		assert.NotContains(t, out, "status", "a reserved column-shadowing key must never survive into the validated document")
	})

	t.Run("patch null deletes a stored key", func(t *testing.T) {
		t.Parallel()
		before := map[string]json.RawMessage{"a": raw(`1`)}
		patch := map[string]json.RawMessage{"a": raw(`null`)}
		out := mergePropertiesForValidation(before, patch)
		assert.NotContains(t, out, "a")
	})

	t.Run("patch overwrites a stored key with a new value", func(t *testing.T) {
		t.Parallel()
		before := map[string]json.RawMessage{"a": raw(`1`)}
		patch := map[string]json.RawMessage{"a": raw(`2`)}
		out := mergePropertiesForValidation(before, patch)
		require.Contains(t, out, "a")
		assert.JSONEq(t, `2`, string(out["a"]))
	})

	t.Run("patch adds a new key alongside stored ones", func(t *testing.T) {
		t.Parallel()
		before := map[string]json.RawMessage{"a": raw(`1`)}
		patch := map[string]json.RawMessage{"b": raw(`2`)}
		out := mergePropertiesForValidation(before, patch)
		assert.Len(t, out, 2)
	})

	t.Run("result collapses to nil when every key is stripped or deleted", func(t *testing.T) {
		t.Parallel()
		before := map[string]json.RawMessage{"status": raw(`"legacy"`)}
		out := mergePropertiesForValidation(before, nil)
		assert.Nil(t, out)
	})
}
