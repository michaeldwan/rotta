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
	status := Status("planned")
	outcome := NewProseLiteral("ship it")
	thing, err := CreateThing(conn, CreateParams{
		Type:       ThingTypeWork,
		Title:      title,
		Status:     status,
		Outcome:    outcome,
		Conditions: NewProseLiteral("verified"),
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
	_, _, err := DeleteThing(conn, thing.ID, false)
	require.NoError(t, err)

	_, err = GetThing(conn, thing.ID)
	var nf *NotFoundError
	assert.ErrorAs(t, err, &nf, "GetThing must not return a tombstoned thing")
}

func TestGetThingByPrefixSkipsTombstoned(t *testing.T) {
	_, conn := connForTest(t)
	// Two things with ids that share a prefix; deleting one makes the other
	// uniquely resolvable by that shared prefix. Entropy-first ids don't cluster
	// by creation time, so the shared prefix is constructed explicitly here.
	const aID = "abcdef0000000000"
	const bID = "abcdef1111111111"
	insertThing(t, conn, aID, "a", "planned")
	insertThing(t, conn, bID, "b", "planned")

	// Before delete the shared prefix is ambiguous.
	const prefix = "abcdef"
	_, err := GetThingByPrefix(conn, prefix)
	var amb *AmbiguousPrefixError
	require.ErrorAs(t, err, &amb, "precondition: prefix is ambiguous while both live")

	_, _, err = DeleteThing(conn, aID, false)
	require.NoError(t, err)

	got, err := GetThingByPrefix(conn, prefix)
	require.NoError(t, err, "prefix now resolves to the one live thing")
	assert.Equal(t, bID, got.ID)
}

func TestListThingsExcludesTombstoned(t *testing.T) {
	_, conn := connForTest(t)
	readyThing(t, conn, "keep")
	drop := readyThing(t, conn, "drop")
	_, _, err := DeleteThing(conn, drop.ID, false)
	require.NoError(t, err)

	got, err := ListThings(conn, ListParams{Status: []Status{"planned"}})
	require.NoError(t, err)
	assert.Contains(t, thingTitles(got), "keep")
	assert.NotContains(t, thingTitles(got), "drop")
}

func TestListThingsPropertyFilterExcludesTombstonedValue(t *testing.T) {
	_, conn := connForTest(t)
	thing, err := CreateThing(conn, CreateParams{Type: ThingTypeWork, Title: "keep"})
	require.NoError(t, err)
	require.NoError(t, SetProperty(conn, thing.ID, "junk", json.RawMessage(`"here"`)))

	filter := ListParams{Status: []Status{"observed"}, Properties: map[string][]string{"junk": {`"here"`}}}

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
	_, _, err := DeleteThing(conn, drop.ID, false)
	require.NoError(t, err)

	got, err := ListRootThings(conn, nil)
	require.NoError(t, err)
	assert.Contains(t, thingTitles(got), "root-keep")
	assert.NotContains(t, thingTitles(got), "root-drop")
}

func TestGetChildrenExcludesTombstoned(t *testing.T) {
	_, conn := connForTest(t)
	parent := readyThing(t, conn, "parent")
	keep := readyThing(t, conn, "child-keep")
	drop := readyThing(t, conn, "child-drop")
	_, _, err := CreateEdge(conn, keep.ID, parent.ID, CreateEdgeParams{Type: "child_of"})
	require.NoError(t, err)
	_, _, err = CreateEdge(conn, drop.ID, parent.ID, CreateEdgeParams{Type: "child_of"})
	require.NoError(t, err)
	_, _, err = DeleteThing(conn, drop.ID, false)
	require.NoError(t, err)

	got, err := GetChildren(conn, parent.ID)
	require.NoError(t, err)
	assert.Equal(t, []string{"child-keep"}, thingTitles(got))
}

func TestWalkPlanAncestorsExcludesTombstoned(t *testing.T) {
	_, conn := connForTest(t)
	// grandparent <- parent <- leaf. Tombstone the parent: the surviving ancestor
	// walk from leaf must not include the tombstoned parent.
	gp := readyThing(t, conn, "grandparent")
	parent := readyThing(t, conn, "mid-parent")
	leaf := readyThing(t, conn, "leaf")
	_, _, err := CreateEdge(conn, parent.ID, gp.ID, CreateEdgeParams{Type: "child_of"})
	require.NoError(t, err)
	_, _, err = CreateEdge(conn, leaf.ID, parent.ID, CreateEdgeParams{Type: "child_of"})
	require.NoError(t, err)
	// Tombstone the parent directly rather than through DeleteThing: the delete
	// guard now refuses to strand the live leaf, but this test only needs a
	// tombstoned row mid-chain to prove WalkPlanAncestors skips it.
	require.NoError(t, Exec(conn, "UPDATE things SET deleted_at = ? WHERE id = ?", 1, parent.ID))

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
		_, _, err := CreateEdge(conn, c.ID, parent.ID, CreateEdgeParams{Type: "child_of"})
		require.NoError(t, err)
	}
	_, _, err := DeleteThing(conn, drop.ID, false)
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
	_, _, err := DeleteThing(conn, drop.ID, false)
	require.NoError(t, err)

	ids := readyIDs(t, conn)
	assert.Contains(t, ids, keep.ID)
	assert.NotContains(t, ids, drop.ID)
}

// A tombstoned blocker must not keep its target blocked: once the blocker is
// deleted, the target derives back to ready.
func TestEffectiveStatusIgnoresTombstonedBlocker(t *testing.T) {
	_, conn := connForTest(t)
	target := readyThing(t, conn, "target")
	blocker := readyThing(t, conn, "blocker")
	_, _, err := CreateEdge(conn, blocker.ID, target.ID, CreateEdgeParams{Type: "blocks"})
	require.NoError(t, err)

	// While the blocker is live, the target is not ready.
	assert.NotContains(t, readyIDs(t, conn), target.ID, "blocked while blocker live")

	_, _, err = DeleteThing(conn, blocker.ID, false)
	require.NoError(t, err)
	assert.Contains(t, readyIDs(t, conn), target.ID, "tombstoned blocker no longer blocks")
}

func TestFacetDistributionExcludesTombstoned(t *testing.T) {
	_, conn := connForTest(t)
	require.NoError(t, DeclareFacet(conn, Facet{Key: "area", MultiValue: false}))

	_, err := CreateThing(conn, CreateParams{
		Type:       ThingTypeWork,
		Title:      "keep",
		Properties: map[string]json.RawMessage{"area": json.RawMessage(`"db"`)},
	})
	require.NoError(t, err)
	drop, err := CreateThing(conn, CreateParams{
		Type:       ThingTypeWork,
		Title:      "drop",
		Properties: map[string]json.RawMessage{"area": json.RawMessage(`"db"`)},
	})
	require.NoError(t, err)
	_, _, err = DeleteThing(conn, drop.ID, false)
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
