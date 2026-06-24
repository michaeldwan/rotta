package db

import (
	"encoding/json"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestFacetDistributionUnknownKey(t *testing.T) {
	_, conn := connForTest(t)

	_, _, err := FacetDistribution(conn, "milestone")
	require.Error(t, err)
	var nf *NotFoundError
	require.ErrorAs(t, err, &nf)
	assert.Equal(t, KindFacet, nf.Kind)
	assert.Equal(t, "milestone", nf.ID)
}

func TestFacetDistributionEmpty(t *testing.T) {
	_, conn := connForTest(t)

	// 'area' is seeded but no things set it yet.
	buckets, unset, err := FacetDistribution(conn, "area")
	require.NoError(t, err)
	assert.Empty(t, buckets)
	assert.Equal(t, 0, unset, "no things at all → no unset either")
}

func TestFacetDistributionSingleValueAndUnset(t *testing.T) {
	_, conn := connForTest(t)

	mk := func(area string) {
		thing, err := CreateThing(conn, CreateParams{Title: "t", Type: "work"})
		require.NoError(t, err)
		if area != "" {
			require.NoError(t, SetProperty(conn, thing.ID, "area", json.RawMessage(`"`+area+`"`)))
		}
	}
	mk("sync")
	mk("sync")
	mk("sync")
	mk("cli")
	mk("cli")
	mk("tui")
	mk("") // no area — counts as unset

	buckets, unset, err := FacetDistribution(conn, "area")
	require.NoError(t, err)
	require.Len(t, buckets, 3)
	assert.JSONEq(t, `"sync"`, string(buckets[0].Value))
	assert.Equal(t, 3, buckets[0].Count)
	assert.JSONEq(t, `"cli"`, string(buckets[1].Value))
	assert.Equal(t, 2, buckets[1].Count)
	assert.JSONEq(t, `"tui"`, string(buckets[2].Value))
	assert.Equal(t, 1, buckets[2].Count)
	assert.Equal(t, 1, unset)
}

func TestFacetDistributionSortTieBreaksOnValue(t *testing.T) {
	_, conn := connForTest(t)

	for _, v := range []string{"zebra", "apple", "mango"} {
		thing, err := CreateThing(conn, CreateParams{Title: v, Type: "work"})
		require.NoError(t, err)
		require.NoError(t, SetProperty(conn, thing.ID, "area", json.RawMessage(`"`+v+`"`)))
	}

	buckets, _, err := FacetDistribution(conn, "area")
	require.NoError(t, err)
	require.Len(t, buckets, 3)
	assert.JSONEq(t, `"apple"`, string(buckets[0].Value))
	assert.JSONEq(t, `"mango"`, string(buckets[1].Value))
	assert.JSONEq(t, `"zebra"`, string(buckets[2].Value))
}

func TestFacetDistributionMultiValue(t *testing.T) {
	_, conn := connForTest(t)

	// A declared multi-value facet ('scope' was retired in migration 014).
	require.NoError(t, DeclareFacet(conn, Facet{Key: "tags", MultiValue: true}))
	mk := func(tags string) {
		thing, err := CreateThing(conn, CreateParams{Title: "t", Type: "work"})
		require.NoError(t, err)
		require.NoError(t, SetProperty(conn, thing.ID, "tags", json.RawMessage(tags)))
	}
	mk(`["a","b"]`)
	mk(`["a"]`)
	mk(`["c"]`)

	buckets, unset, err := FacetDistribution(conn, "tags")
	require.NoError(t, err)
	require.Len(t, buckets, 3)
	// a appears twice (top); b and c each once, tie-broken by value asc.
	assert.JSONEq(t, `"a"`, string(buckets[0].Value))
	assert.Equal(t, 2, buckets[0].Count)
	assert.JSONEq(t, `"b"`, string(buckets[1].Value))
	assert.Equal(t, 1, buckets[1].Count)
	assert.JSONEq(t, `"c"`, string(buckets[2].Value))
	assert.Equal(t, 1, buckets[2].Count)
	// All three things have at least one tags value, so none are unset.
	assert.Equal(t, 0, unset)

	// A fourth thing with no tags at all counts toward the unset bucket.
	_, err = CreateThing(conn, CreateParams{Title: "bare", Type: "work"})
	require.NoError(t, err)

	_, unset, err = FacetDistribution(conn, "tags")
	require.NoError(t, err)
	assert.Equal(t, 1, unset)
}

func TestFacetDistributionMultiValueNullAndEmpty(t *testing.T) {
	_, conn := connForTest(t)

	require.NoError(t, DeclareFacet(conn, Facet{Key: "tags", MultiValue: true}))

	// Array of only nulls and an empty array both count as unset, not as buckets.
	t1, err := CreateThing(conn, CreateParams{Title: "nulls", Type: "work"})
	require.NoError(t, err)
	require.NoError(t, SetProperty(conn, t1.ID, "tags", json.RawMessage(`[null, null]`)))

	t2, err := CreateThing(conn, CreateParams{Title: "mixed", Type: "work"})
	require.NoError(t, err)
	require.NoError(t, SetProperty(conn, t2.ID, "tags", json.RawMessage(`[null, "a"]`)))

	buckets, unset, err := FacetDistribution(conn, "tags")
	require.NoError(t, err)
	require.Len(t, buckets, 1, "only the non-null 'a' contributes a bucket")
	assert.JSONEq(t, `"a"`, string(buckets[0].Value))
	assert.Equal(t, 1, buckets[0].Count)
	// t1 has only nulls → unset; t2 has at least one real value → not unset.
	assert.Equal(t, 1, unset)
}

func TestFacetDistributionMultiValueMalformedSurfaces(t *testing.T) {
	_, conn := connForTest(t)

	require.NoError(t, DeclareFacet(conn, Facet{Key: "tags", MultiValue: true}))

	thing, err := CreateThing(conn, CreateParams{Title: "bad", Type: "work"})
	require.NoError(t, err)
	// Bypass write-path normalization by stuffing a string into a multi-value facet.
	require.NoError(t, SetProperty(conn, thing.ID, "tags", json.RawMessage(`"not-an-array"`)))

	_, _, err = FacetDistribution(conn, "tags")
	require.Error(t, err, "non-array value for multi-value facet must surface as an error")
	assert.Contains(t, err.Error(), thing.ID)
}

func TestFacetDistributionNumericValues(t *testing.T) {
	_, conn := connForTest(t)

	// Numeric facet values sort and bucket distinctly from strings.
	require.NoError(t, DeclareFacet(conn, Facet{Key: "weight"}))
	for _, v := range []string{"1", "1", "2", "10"} {
		thing, err := CreateThing(conn, CreateParams{Title: v, Type: "work"})
		require.NoError(t, err)
		require.NoError(t, SetProperty(conn, thing.ID, "weight", json.RawMessage(v)))
	}

	buckets, _, err := FacetDistribution(conn, "weight")
	require.NoError(t, err)
	require.Len(t, buckets, 3)
	// 1 has count 2 (top); 10 and 2 tie at 1, value-asc by canonical JSON string → "10" < "2".
	assert.Equal(t, json.RawMessage("1"), buckets[0].Value)
	assert.Equal(t, 2, buckets[0].Count)
	assert.Equal(t, json.RawMessage("10"), buckets[1].Value)
	assert.Equal(t, json.RawMessage("2"), buckets[2].Value)
}
