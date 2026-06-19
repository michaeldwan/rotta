package db

import (
	"encoding/json"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"zombiezen.com/go/sqlite"
)

// readyThing creates a planned thing with an outcome — actionable on its own,
// so it surfaces in ListReady unless excluded.
func readyThing(t *testing.T, conn *sqlite.Conn, title string) Thing {
	t.Helper()
	status := "planned"
	outcome := "ship it"
	thing, err := CreateThing(conn, CreateParams{
		Type:    string(ThingTypeWork),
		Title:   title,
		Status:  status,
		Outcome: outcome,
	})
	require.NoError(t, err)
	return thing
}

func thingTitles(things []Thing) []string {
	out := make([]string, len(things))
	for i, th := range things {
		out[i] = th.Title
	}
	return out
}

func TestGetThingExcludesTombstoned(t *testing.T) {
	_, conn := connForTest(t)
	thing := readyThing(t, conn, "gone")
	_, err := DeleteThing(conn, thing.ID)
	require.NoError(t, err)

	_, err = GetThing(conn, thing.ID)
	var nf *NotFoundError
	assert.ErrorAs(t, err, &nf, "GetThing must not return a tombstoned thing")
}

func TestGetThingByPrefixSkipsTombstoned(t *testing.T) {
	_, conn := connForTest(t)
	// Two things sharing a prefix; deleting one makes the other uniquely
	// resolvable by that shared prefix.
	a, err := CreateThing(conn, CreateParams{Type: string(ThingTypeWork), Title: "a"})
	require.NoError(t, err)
	b, err := CreateThing(conn, CreateParams{Type: string(ThingTypeWork), Title: "b"})
	require.NoError(t, err)

	// They share the ULID time prefix; the first 6 chars match. Before delete
	// that prefix is ambiguous.
	prefix := a.ID[:6]
	require.Equal(t, prefix, b.ID[:6], "test assumes a shared time prefix")
	_, err = GetThingByPrefix(conn, prefix)
	var amb *AmbiguousPrefixError
	require.ErrorAs(t, err, &amb, "precondition: prefix is ambiguous while both live")

	_, err = DeleteThing(conn, a.ID)
	require.NoError(t, err)

	got, err := GetThingByPrefix(conn, prefix)
	require.NoError(t, err, "prefix now resolves to the one live thing")
	assert.Equal(t, b.ID, got.ID)
}

// A deleted thing's log goes with it: the live-only resolver hides the thing,
// and DeleteThing has already removed its change rows, so `things log` has
// nothing to resolve or show.
func TestDeleteRemovesChangeHistory(t *testing.T) {
	_, conn := connForTest(t)
	thing := readyThing(t, conn, "audited")
	// The create change exists before the delete.
	pre, err := GetLog(conn, thing.ID)
	require.NoError(t, err)
	require.NotEmpty(t, pre, "precondition: the create change is logged")

	_, err = DeleteThing(conn, thing.ID)
	require.NoError(t, err)

	_, err = GetThingByPrefix(conn, thing.ID)
	var nf *NotFoundError
	require.ErrorAs(t, err, &nf, "live-only resolver hides the deleted thing")

	post, err := GetLog(conn, thing.ID)
	require.NoError(t, err)
	assert.Empty(t, post, "delete removes the thing's change history")
}

func TestListThingsExcludesTombstoned(t *testing.T) {
	_, conn := connForTest(t)
	readyThing(t, conn, "keep")
	drop := readyThing(t, conn, "drop")
	_, err := DeleteThing(conn, drop.ID)
	require.NoError(t, err)

	got, err := ListThings(conn, ListParams{Status: []string{"planned"}})
	require.NoError(t, err)
	assert.Contains(t, thingTitles(got), "keep")
	assert.NotContains(t, thingTitles(got), "drop")
}

func TestListThingsPropertyFilterExcludesTombstonedValue(t *testing.T) {
	_, conn := connForTest(t)
	thing, err := CreateThing(conn, CreateParams{Type: string(ThingTypeWork), Title: "keep"})
	require.NoError(t, err)
	require.NoError(t, SetProperty(conn, thing.ID, "junk", json.RawMessage(`"here"`)))

	filter := ListParams{Status: []string{"observed"}, Properties: map[string][]string{"junk": {`"here"`}}}

	// Sanity: the filter matches while the value is live.
	got, err := ListThings(conn, filter)
	require.NoError(t, err)
	require.Equal(t, []string{"keep"}, thingTitles(got))

	// Tombstone the value via SetProperties(null); the row stays with deleted_at set.
	require.NoError(t, SetProperties(conn, thing.ID, map[string]json.RawMessage{"junk": json.RawMessage(`null`)}))

	got, err = ListThings(conn, filter)
	require.NoError(t, err)
	assert.NotContains(t, thingTitles(got), "keep", "tombstoned property value must not satisfy the filter")
}

func TestListRootThingsExcludesTombstoned(t *testing.T) {
	_, conn := connForTest(t)
	readyThing(t, conn, "root-keep")
	drop := readyThing(t, conn, "root-drop")
	_, err := DeleteThing(conn, drop.ID)
	require.NoError(t, err)

	got, err := ListRootThings(conn)
	require.NoError(t, err)
	assert.Contains(t, thingTitles(got), "root-keep")
	assert.NotContains(t, thingTitles(got), "root-drop")
}

func TestGetChildrenExcludesTombstoned(t *testing.T) {
	_, conn := connForTest(t)
	parent := readyThing(t, conn, "parent")
	keep := readyThing(t, conn, "child-keep")
	drop := readyThing(t, conn, "child-drop")
	_, err := CreateEdge(conn, keep.ID, parent.ID, CreateEdgeParams{Type: "child_of"})
	require.NoError(t, err)
	_, err = CreateEdge(conn, drop.ID, parent.ID, CreateEdgeParams{Type: "child_of"})
	require.NoError(t, err)
	_, err = DeleteThing(conn, drop.ID)
	require.NoError(t, err)

	got, err := GetChildren(conn, parent.ID)
	require.NoError(t, err)
	assert.Equal(t, []string{"child-keep"}, thingTitles(got))
}

func TestWalkPlanAncestorsExcludesTombstoned(t *testing.T) {
	_, conn := connForTest(t)
	// grandparent <- parent <- leaf. Delete the parent: the surviving ancestor
	// walk from leaf must not include the tombstoned parent.
	gp := readyThing(t, conn, "grandparent")
	parent := readyThing(t, conn, "mid-parent")
	leaf := readyThing(t, conn, "leaf")
	_, err := CreateEdge(conn, parent.ID, gp.ID, CreateEdgeParams{Type: "child_of"})
	require.NoError(t, err)
	_, err = CreateEdge(conn, leaf.ID, parent.ID, CreateEdgeParams{Type: "child_of"})
	require.NoError(t, err)
	_, err = DeleteThing(conn, parent.ID)
	require.NoError(t, err)

	got, err := WalkPlanAncestors(conn, leaf.ID)
	require.NoError(t, err)
	assert.NotContains(t, thingTitles(got), "mid-parent", "tombstoned ancestor excluded")
}

func TestGetSiblingsExcludesTombstoned(t *testing.T) {
	_, conn := connForTest(t)
	parent := readyThing(t, conn, "sib-parent")
	me := readyThing(t, conn, "me")
	keep := readyThing(t, conn, "sib-keep")
	drop := readyThing(t, conn, "sib-drop")
	for _, c := range []Thing{me, keep, drop} {
		_, err := CreateEdge(conn, c.ID, parent.ID, CreateEdgeParams{Type: "child_of"})
		require.NoError(t, err)
	}
	_, err := DeleteThing(conn, drop.ID)
	require.NoError(t, err)

	got, err := GetSiblings(conn, me.ID)
	require.NoError(t, err)
	assert.Contains(t, thingTitles(got), "sib-keep")
	assert.NotContains(t, thingTitles(got), "sib-drop")
}

func TestListReadyExcludesTombstoned(t *testing.T) {
	_, conn := connForTest(t)
	keep := readyThing(t, conn, "ready-keep")
	drop := readyThing(t, conn, "ready-drop")
	_, err := DeleteThing(conn, drop.ID)
	require.NoError(t, err)

	ids := readyIDs(t, conn, "")
	assert.Contains(t, ids, keep.ID)
	assert.NotContains(t, ids, drop.ID)
}

// A tombstoned blocker must not keep its target blocked: once the blocker is
// deleted, the target derives back to ready.
func TestEffectiveStatusIgnoresTombstonedBlocker(t *testing.T) {
	_, conn := connForTest(t)
	target := readyThing(t, conn, "target")
	blocker := readyThing(t, conn, "blocker")
	_, err := CreateEdge(conn, blocker.ID, target.ID, CreateEdgeParams{Type: "blocks"})
	require.NoError(t, err)

	// While the blocker is live, the target is not ready.
	assert.NotContains(t, readyIDs(t, conn, ""), target.ID, "blocked while blocker live")

	_, err = DeleteThing(conn, blocker.ID)
	require.NoError(t, err)
	assert.Contains(t, readyIDs(t, conn, ""), target.ID, "tombstoned blocker no longer blocks")
}

func TestFacetDistributionExcludesTombstoned(t *testing.T) {
	_, conn := connForTest(t)
	require.NoError(t, DeclareFacet(conn, Facet{Key: "area", MultiValue: false}))

	_, err := CreateThing(conn, CreateParams{
		Type:       string(ThingTypeWork),
		Title:      "keep",
		Properties: map[string]json.RawMessage{"area": json.RawMessage(`"db"`)},
	})
	require.NoError(t, err)
	drop, err := CreateThing(conn, CreateParams{
		Type:       string(ThingTypeWork),
		Title:      "drop",
		Properties: map[string]json.RawMessage{"area": json.RawMessage(`"db"`)},
	})
	require.NoError(t, err)
	_, err = DeleteThing(conn, drop.ID)
	require.NoError(t, err)

	buckets, unset, err := FacetDistribution(conn, "area")
	require.NoError(t, err)
	require.Len(t, buckets, 1)
	assert.Equal(t, "db", string(jsonUnquote(buckets[0].Value)))
	assert.Equal(t, 1, buckets[0].Count, "tombstoned thing's property not counted")
	assert.Equal(t, 0, unset, "tombstoned thing not counted toward the total")
}

// jsonUnquote strips the surrounding quotes from a canonical JSON string value
// for terse assertions.
func jsonUnquote(v json.RawMessage) string {
	var s string
	if err := json.Unmarshal(v, &s); err != nil {
		return string(v)
	}
	return s
}
