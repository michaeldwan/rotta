package db

import (
	"encoding/json"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"zombiezen.com/go/sqlite"
)

// readyThing creates a planned thing with an outcome, and its goal stamped
// approved — actionable on its own, so it surfaces in ListReady unless
// excluded.
func readyThing(t *testing.T, conn *sqlite.Conn, title string) Thing {
	t.Helper()
	status := Status("planned")
	thing, err := CreateThing(conn, CreateParams{
		Title:  title,
		Status: status,
		Goals:  []GoalDeclaration{{Outcome: "ship it", Verification: "verified"}},
	})
	require.NoError(t, err)
	return stampFirstGoalApproved(t, conn, thing)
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
	_, _, err := DeleteThing(conn, thing.ID)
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

	_, _, err = DeleteThing(conn, aID)
	require.NoError(t, err)

	got, err := GetThingByPrefix(conn, prefix)
	require.NoError(t, err, "prefix now resolves to the one live thing")
	assert.Equal(t, bID, got.ID)
}

func TestListThingsExcludesTombstoned(t *testing.T) {
	_, conn := connForTest(t)
	readyThing(t, conn, "keep")
	drop := readyThing(t, conn, "drop")
	_, _, err := DeleteThing(conn, drop.ID)
	require.NoError(t, err)

	got, err := ListThings(conn, ListParams{Status: []Status{"planned"}})
	require.NoError(t, err)
	assert.Contains(t, thingTitles(got), "keep")
	assert.NotContains(t, thingTitles(got), "drop")
}

func TestListThingsPropertyFilterExcludesTombstonedValue(t *testing.T) {
	_, conn := connForTest(t)
	thing, err := CreateThing(conn, CreateParams{Title: "keep"})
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
	_, _, err := DeleteThing(conn, drop.ID)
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
	_, _, err = DeleteThing(conn, drop.ID)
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
	_, _, err := DeleteThing(conn, drop.ID)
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
	_, _, err := DeleteThing(conn, drop.ID)
	require.NoError(t, err)

	ids := readyIDs(t, conn)
	assert.Contains(t, ids, keep.ID)
	assert.NotContains(t, ids, drop.ID)
}

// A tombstoned blocker must not keep its target blocked: once the blocker is
// deleted, the target derives back to ready.
func TestFrontierIgnoresTombstonedBlocker(t *testing.T) {
	_, conn := connForTest(t)
	target := readyThing(t, conn, "target")
	blocker := readyThing(t, conn, "blocker")
	_, _, err := CreateEdge(conn, blocker.ID, target.ID, CreateEdgeParams{Type: "blocks"})
	require.NoError(t, err)

	// While the blocker is live, the target is not ready.
	assert.NotContains(t, readyIDs(t, conn), target.ID, "blocked while blocker live")

	_, _, err = DeleteThing(conn, blocker.ID)
	require.NoError(t, err)
	assert.Contains(t, readyIDs(t, conn), target.ID, "tombstoned blocker no longer blocks")
}

func TestFacetDistributionExcludesTombstoned(t *testing.T) {
	_, conn := connForTest(t)
	require.NoError(t, DeclareFacet(conn, Facet{Key: "area", MultiValue: false}))

	_, err := CreateThing(conn, CreateParams{
		Title:      "keep",
		Properties: map[string]json.RawMessage{"area": json.RawMessage(`"db"`)},
	})
	require.NoError(t, err)
	drop, err := CreateThing(conn, CreateParams{
		Title:      "drop",
		Properties: map[string]json.RawMessage{"area": json.RawMessage(`"db"`)},
	})
	require.NoError(t, err)
	_, _, err = DeleteThing(conn, drop.ID)
	require.NoError(t, err)

	buckets, unset, err := FacetDistribution(conn, "area")
	require.NoError(t, err)
	require.Len(t, buckets, 1)
	assert.Equal(t, "db", string(jsonUnquote(buckets[0].Value)))
	assert.Equal(t, 1, buckets[0].Count, "tombstoned thing's property not counted")
	assert.Equal(t, 0, unset, "tombstoned thing not counted toward the total")
}

// TestListThingsFrontierFilterMatchesReadySet asserts a `frontier=[ready]`
// filter returns exactly the `things ready` set (leaf r1qqhz7c31dnyash,
// condition 1): a planned thing with an outcome and no blocker is ready; one
// with an open blocker derives to blocked and must be excluded.
func TestListThingsFrontierFilterMatchesReadySet(t *testing.T) {
	_, conn := connForTest(t)
	ready := readyThing(t, conn, "ready")
	blocker := readyThing(t, conn, "blocker")
	blocked := readyThing(t, conn, "blocked")
	_, _, err := CreateEdge(conn, blocker.ID, blocked.ID, CreateEdgeParams{Type: "blocks"})
	require.NoError(t, err)

	got, err := ListThings(conn, ListParams{Frontier: []Frontier{FrontierReady}})
	require.NoError(t, err)
	assert.ElementsMatch(t, readyIDs(t, conn), thingIDs(got))
	assert.Contains(t, thingIDs(got), ready.ID)
	assert.NotContains(t, thingIDs(got), blocked.ID)
}

// TestListThingsStatusFilterSelectsAuthoredLifecycle asserts `status=[planned]`
// still returns every authored-planned row regardless of derived frontier
// (leaf r1qqhz7c31dnyash, condition 2): a blocked one derives to blocked but
// stays included because status filtering is authored-lifecycle-only.
func TestListThingsStatusFilterSelectsAuthoredLifecycle(t *testing.T) {
	_, conn := connForTest(t)
	ready := readyThing(t, conn, "ready")
	blocker := readyThing(t, conn, "blocker")
	blocked := readyThing(t, conn, "blocked")
	_, _, err := CreateEdge(conn, blocker.ID, blocked.ID, CreateEdgeParams{Type: "blocks"})
	require.NoError(t, err)

	got, err := ListThings(conn, ListParams{Status: []Status{"planned"}})
	require.NoError(t, err)
	ids := thingIDs(got)
	assert.Contains(t, ids, ready.ID)
	assert.Contains(t, ids, blocked.ID, "authored-planned row included even though its frontier derives to blocked")
	assert.Contains(t, ids, blocker.ID)
}

// TestListThingsFrontierFilterNarrowsWithinStatusPrefilter asserts frontier
// selects WITHIN the status prefilter's result rather than widening it (leaf
// r1qqhz7c31dnyash, condition 4): frontier=ready under the default live-status
// prefilter is a subset of that default set, and a frontier value that only
// exists outside the live prefilter (a terminal mirror) returns nothing unless
// status is also widened to include it.
func TestListThingsFrontierFilterNarrowsWithinStatusPrefilter(t *testing.T) {
	_, conn := connForTest(t)
	ready := readyThing(t, conn, "ready")
	done := readyThing(t, conn, "done")
	setStatus(t, conn, done.ID, "done")

	// frontier=ready under the default (live) status prefilter: a subset of the
	// default live set, not a widening of it.
	got, err := ListThings(conn, ListParams{Frontier: []Frontier{FrontierReady}})
	require.NoError(t, err)
	live, err := ListThings(conn, ListParams{})
	require.NoError(t, err)
	assert.Subset(t, thingIDs(live), thingIDs(got))
	assert.Contains(t, thingIDs(got), ready.ID)

	// frontier=done mirrors the terminal status "done", which the default live
	// prefilter excludes — so it must return nothing without also widening
	// Status, proving frontier never widens the prefilter on its own.
	got, err = ListThings(conn, ListParams{Frontier: []Frontier{Frontier("done")}})
	require.NoError(t, err)
	assert.Empty(t, got, "frontier filter must not widen the default live-status prefilter")

	// Widening Status to include "done" makes the same frontier value reachable.
	got, err = ListThings(conn, ListParams{Status: []Status{"done"}, Frontier: []Frontier{Frontier("done")}})
	require.NoError(t, err)
	assert.Equal(t, []string{done.ID}, thingIDs(got))
}

// TestListThingsEmptyFrontierIsNoOp asserts an empty (or omitted) Frontier
// filter doesn't constrain the result at all — it must match the default
// live-status listing exactly, not filter to nothing.
func TestListThingsEmptyFrontierIsNoOp(t *testing.T) {
	_, conn := connForTest(t)
	readyThing(t, conn, "a")
	readyThing(t, conn, "b")

	withEmpty, err := ListThings(conn, ListParams{Frontier: []Frontier{}})
	require.NoError(t, err)
	withNil, err := ListThings(conn, ListParams{})
	require.NoError(t, err)
	assert.ElementsMatch(t, thingIDs(withNil), thingIDs(withEmpty))
	assert.Len(t, withEmpty, 2)
}

// TestListThingsFrontierNarrowsNonDefaultStatus asserts frontier post-filters
// within an explicit (non-default) Status prefilter too, not just the
// default live set: Status=[observed] with Frontier=[ready] must exclude an
// observed thing (observed has no outcome, so it never derives to ready) even
// though observed rows pass the Status prefilter.
func TestListThingsFrontierNarrowsNonDefaultStatus(t *testing.T) {
	_, conn := connForTest(t)
	observed, err := CreateThing(conn, CreateParams{Title: "just captured"})
	require.NoError(t, err)
	require.Equal(t, Status("observed"), observed.Status)

	got, err := ListThings(conn, ListParams{Status: []Status{"observed"}, Frontier: []Frontier{FrontierReady}})
	require.NoError(t, err)
	assert.Empty(t, got, "an observed thing never derives to ready, so the frontier filter narrows it out")

	// The same Status prefilter with no Frontier filter still returns it —
	// proving the exclusion above comes from the frontier post-filter, not
	// the Status prefilter itself.
	got, err = ListThings(conn, ListParams{Status: []Status{"observed"}})
	require.NoError(t, err)
	assert.Equal(t, []string{observed.ID}, thingIDs(got))
}

// thingIDs projects a thing slice to its ids, for set-style assertions.
func thingIDs(things []Thing) []string {
	out := make([]string, len(things))
	for i, th := range things {
		out[i] = th.ID
	}
	return out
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
