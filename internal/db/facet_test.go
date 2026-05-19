package db

import (
	"encoding/json"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestSeededFacets(t *testing.T) {
	_, conn := connForTest(t)

	facets, err := ListFacets(conn)
	require.NoError(t, err)
	require.Len(t, facets, 4)

	byKey := map[string]Facet{}
	for _, f := range facets {
		byKey[f.Key] = f
	}

	// Seeds are deterministic across machines: fixed-epoch timestamps and a
	// 'seed' updated_by so sync LWW doesn't flap on first contact.
	want := map[string]Facet{
		"area":     {Key: "area", MultiValue: false, AutoPopulate: ""},
		"priority": {Key: "priority", MultiValue: false, AutoPopulate: ""},
		"type":     {Key: "type", MultiValue: false, AutoPopulate: ""},
		"scope":    {Key: "scope", MultiValue: true, AutoPopulate: "provenance"},
	}
	zero := FormatMS(0)
	for key, w := range want {
		got := byKey[key]
		w.CreatedAt = zero
		w.UpdatedAt = zero
		w.UpdatedBy = "seed"
		assert.Equal(t, w, got, "seeded facet %q", key)
	}
}

func TestGetFacet(t *testing.T) {
	_, conn := connForTest(t)

	got, ok, err := GetFacet(conn, "scope")
	require.NoError(t, err)
	require.True(t, ok)
	assert.Equal(t, "scope", got.Key)
	assert.True(t, got.MultiValue)
	assert.Equal(t, "provenance", got.AutoPopulate)

	_, ok, err = GetFacet(conn, "nonexistent")
	require.NoError(t, err)
	assert.False(t, ok)
}

func TestDeclareFacetRoundTrip(t *testing.T) {
	_, conn := connForTest(t)

	require.NoError(t, DeclareFacet(conn, Facet{
		Key:          "milestone",
		MultiValue:   true,
		AutoPopulate: "provenance",
	}))

	got, ok, err := GetFacet(conn, "milestone")
	require.NoError(t, err)
	require.True(t, ok)
	assert.Equal(t, "milestone", got.Key)
	assert.True(t, got.MultiValue)
	assert.Equal(t, "provenance", got.AutoPopulate)
}

func TestDeclareFacetIdempotent(t *testing.T) {
	_, conn := connForTest(t)

	// First declare wins; second is a silent no-op (no error, no shape change).
	require.NoError(t, DeclareFacet(conn, Facet{Key: "custom", MultiValue: true}))
	require.NoError(t, DeclareFacet(conn, Facet{Key: "custom", MultiValue: false}))

	got, ok, err := GetFacet(conn, "custom")
	require.NoError(t, err)
	require.True(t, ok)
	assert.True(t, got.MultiValue, "first declaration's shape preserved")
}

func TestDeclareFacetRequiresKey(t *testing.T) {
	_, conn := connForTest(t)
	require.Error(t, DeclareFacet(conn, Facet{Key: ""}))
}

func TestUndeclareFacetPreservesPropertyValues(t *testing.T) {
	_, conn := connForTest(t)

	thing, err := CreateThing(conn, CreateParams{Title: "T", Type: "task"})
	require.NoError(t, err)
	require.NoError(t, SetProperty(conn, thing.ID, "area", json.RawMessage(`"sync"`)))

	require.NoError(t, UndeclareFacet(conn, "area"))

	_, ok, err := GetFacet(conn, "area")
	require.NoError(t, err)
	assert.False(t, ok, "facet declaration removed")

	props, err := GetProperties(conn, thing.ID)
	require.NoError(t, err)
	assert.JSONEq(t, `"sync"`, string(props["area"]), "property value untouched")
}

func TestUndeclareFacetMissingIsNoOp(t *testing.T) {
	_, conn := connForTest(t)
	require.NoError(t, UndeclareFacet(conn, "never-declared"))
}

func TestUndeclareThenRedeclareResurrects(t *testing.T) {
	_, conn := connForTest(t)

	require.NoError(t, DeclareFacet(conn, Facet{Key: "milestone", MultiValue: false}))
	require.NoError(t, UndeclareFacet(conn, "milestone"))

	_, ok, err := GetFacet(conn, "milestone")
	require.NoError(t, err)
	require.False(t, ok, "tombstoned facet absent from live reads")

	// Re-declare with a different shape: resurrection takes the new shape.
	require.NoError(t, DeclareFacet(conn, Facet{Key: "milestone", MultiValue: true, AutoPopulate: "provenance"}))

	got, ok, err := GetFacet(conn, "milestone")
	require.NoError(t, err)
	require.True(t, ok, "re-declare resurrects the tombstoned row")
	assert.True(t, got.MultiValue)
	assert.Equal(t, "provenance", got.AutoPopulate)
}

func TestUndeclareExcludedFromList(t *testing.T) {
	_, conn := connForTest(t)

	require.NoError(t, UndeclareFacet(conn, "area"))

	facets, err := ListFacets(conn)
	require.NoError(t, err)
	for _, f := range facets {
		assert.NotEqual(t, "area", f.Key, "tombstoned facet excluded from list")
	}
	assert.Len(t, facets, 3)
}
