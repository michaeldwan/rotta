package schema

import (
	"encoding/json"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/michaeldwan/things/internal/db"
)

// White-box (package schema, not schema_test): mergeUpdateDocument and
// mergePropertiesForValidation are unexported and otherwise only exercised
// indirectly through DB-backed integration tests
// (cmd/things/update_validation_test.go, internal/web/web_test.go).
// These pin the merge/gate-scoping decisions directly against the pure
// functions, without a database.

func TestMergeUpdateDocument(t *testing.T) {
	t.Parallel()

	before := db.Thing{
		ID:       "x",
		Title:    "before title",
		Body:     "before body",
		Status:   db.StatusObserved,
		Subtype:  "idea",
		Priority: 1,
		Scopes:   []string{"inbox"},
	}

	t.Run("empty patch keeps every stored value", func(t *testing.T) {
		t.Parallel()
		merged := mergeUpdateDocument(before, db.UpdateParams{})
		assert.Equal(t, "before title", merged["title"])
		assert.Equal(t, "before body", merged["body"])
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
	})

	t.Run("subtype omitted from the merged doc when stored and patched both empty", func(t *testing.T) {
		t.Parallel()
		bare := db.Thing{ID: "x", Title: "t", Status: db.StatusObserved}
		merged := mergeUpdateDocument(bare, db.UpdateParams{})
		_, present := merged["subtype"]
		assert.False(t, present, "an always-empty subtype should not force the key into the merged doc")
	})

	t.Run("subtype present when the patch sets it, even to empty", func(t *testing.T) {
		t.Parallel()
		bare := db.Thing{ID: "x", Title: "t", Status: db.StatusObserved}
		empty := ""
		merged := mergeUpdateDocument(bare, db.UpdateParams{Subtype: &empty})
		v, present := merged["subtype"]
		assert.True(t, present, "an explicit patch to subtype must appear even if the value is empty")
		assert.Equal(t, "", v)
	})

	t.Run("scopes omitted from the merged doc when the stored row has none", func(t *testing.T) {
		t.Parallel()
		bare := db.Thing{ID: "x", Title: "t", Status: db.StatusObserved}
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

	t.Run("status enters the merged doc only when the patch supplies one", func(t *testing.T) {
		t.Parallel()
		// With the declaration gate gone from the schema, status is pulled into the
		// merged doc solely so the terminal-message gate runs against the
		// transition the patch makes — so only a status-carrying patch pulls it in.
		observed := db.Thing{ID: "x", Title: "t", Status: db.StatusObserved}
		canceled := db.StatusCanceled
		mergedStatus := mergeUpdateDocument(observed, db.UpdateParams{Status: &canceled})
		v, present := mergedStatus["status"]
		assert.True(t, present, "a status patch pulls status in so the terminal-message gate runs")
		assert.Equal(t, db.StatusCanceled, v)
	})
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
