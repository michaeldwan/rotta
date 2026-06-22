package db

import (
	"encoding/json"
	"strings"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"zombiezen.com/go/sqlite"
)

func TestListRootThingsExcludesChildren(t *testing.T) {
	_, conn := connForTest(t)
	parent := mkThing(t, conn, "parent")
	child := mkThing(t, conn, "child")
	other := mkThing(t, conn, "other")

	_, err := CreateEdge(conn, child.ID, parent.ID, CreateEdgeParams{Type: "child_of"})
	require.NoError(t, err, "link child_of")

	roots, err := ListRootThings(conn, nil)
	require.NoError(t, err, "ListRootThings")
	require.Len(t, roots, 2, "got %d roots, want 2: %+v", len(roots), roots)
	ids := map[string]bool{}
	for _, r := range roots {
		ids[r.ID] = true
	}
	assert.True(t, ids[parent.ID] && ids[other.ID] && !ids[child.ID], "roots = %v; want parent + other only", ids)
}

func TestListRootThingsTreatsUnlinkedChildAsRoot(t *testing.T) {
	_, conn := connForTest(t)
	parent := mkThing(t, conn, "parent")
	child := mkThing(t, conn, "child")

	_, err := CreateEdge(conn, child.ID, parent.ID, CreateEdgeParams{Type: "child_of"})
	require.NoError(t, err, "link")
	_, err = DeleteEdge(conn, child.ID, parent.ID, DeleteEdgeParams{Type: "child_of"})
	require.NoError(t, err, "unlink")

	roots, err := ListRootThings(conn, nil)
	require.NoError(t, err, "ListRootThings")
	ids := map[string]bool{}
	for _, r := range roots {
		ids[r.ID] = true
	}
	assert.True(t, ids[parent.ID] && ids[child.ID], "roots = %v; want parent + child both present", ids)
}

func TestListRootThingsOrderByPriority(t *testing.T) {
	_, conn := connForTest(t)
	low := mkThingWithProps(t, conn, "low", map[string]string{"priority": `"low"`})
	crit := mkThingWithProps(t, conn, "crit", map[string]string{"priority": `"critical"`})
	none := mkThing(t, conn, "none")
	high := mkThingWithProps(t, conn, "high", map[string]string{"priority": `"high"`})
	med := mkThingWithProps(t, conn, "med", map[string]string{"priority": `"medium"`})

	roots, err := ListRootThings(conn, nil)
	require.NoError(t, err, "ListRootThings")
	gotIDs := make([]string, len(roots))
	for i, r := range roots {
		gotIDs[i] = r.ID
	}
	want := []string{crit.ID, high.ID, med.ID, low.ID, none.ID}
	for i := range want {
		assert.Equal(t, want[i], gotIDs[i], "position %d (titles: %s)", i, titles(roots))
	}
}

func TestListRootThingsOrderBySeqWithinPriority(t *testing.T) {
	_, conn := connForTest(t)
	a := mkThingWithProps(t, conn, "a", map[string]string{"priority": `"high"`, "seq": "3000"})
	b := mkThingWithProps(t, conn, "b", map[string]string{"priority": `"high"`, "seq": "1000"})
	c := mkThingWithProps(t, conn, "c", map[string]string{"priority": `"high"`, "seq": "2000"})

	roots, err := ListRootThings(conn, nil)
	require.NoError(t, err, "ListRootThings")
	want := []string{b.ID, c.ID, a.ID}
	for i := range want {
		assert.Equal(t, want[i], roots[i].ID, "position %d", i)
	}
}

func TestListRootThingsAttachesProperties(t *testing.T) {
	_, conn := connForTest(t)
	mkThingWithProps(t, conn, "a", map[string]string{"priority": `"high"`, "area": `"spine"`})

	roots, err := ListRootThings(conn, nil)
	require.NoError(t, err, "ListRootThings")
	require.Len(t, roots, 1, "got %d roots", len(roots))
	require.NotNil(t, roots[0].Properties, "properties not attached")
	assert.Equal(t, `"high"`, string(roots[0].Properties["priority"]), "priority = %s", roots[0].Properties["priority"])
	assert.Equal(t, `"spine"`, string(roots[0].Properties["area"]), "area = %s", roots[0].Properties["area"])
}

// TestListRootThingsScopeFilter pins the scope filter on ListRootThings: a
// non-empty scope keeps only matching roots, and a nonexistent scope returns
// nothing. (That a matched root brings its whole subtree intact is the
// composer's job, covered by view.TestForestScopeGatesAtRoot.)
func TestListRootThingsScopeFilter(t *testing.T) {
	_, conn := connForTest(t)
	alpha := mkThingWithProps(t, conn, "alpha root", map[string]string{"scope": `["proj/alpha"]`})
	// Child carries a different scope; it must still come back under its alpha root.
	child := mkThingWithProps(t, conn, "alpha child", map[string]string{"scope": `["proj/beta"]`})
	_, err := CreateEdge(conn, child.ID, alpha.ID, CreateEdgeParams{Type: "child_of"})
	require.NoError(t, err, "link child_of")
	mkThingWithProps(t, conn, "beta root", map[string]string{"scope": `["proj/beta"]`})

	// Filtering to alpha returns only the alpha root (beta root absent).
	roots, err := ListRootThings(conn, []string{"proj/alpha"})
	require.NoError(t, err, "ListRootThings")
	require.Len(t, roots, 1, "got %d roots, want 1: %s", len(roots), titles(roots))
	assert.Equal(t, alpha.ID, roots[0].ID)

	// A scope no thing carries returns nothing.
	none, err := ListRootThings(conn, []string{"proj/nope"})
	require.NoError(t, err, "ListRootThings")
	assert.Empty(t, none)
}

func mkThingWithProps(t *testing.T, conn *sqlite.Conn, title string, props map[string]string) Thing {
	t.Helper()
	p := map[string]json.RawMessage{}
	for k, v := range props {
		p[k] = json.RawMessage(v)
	}
	thing, err := CreateThing(conn, CreateParams{Type: ThingTypeWork, Title: title, Properties: p})
	require.NoError(t, err, "CreateThing(%s)", title)
	return thing
}

func titles(things []Thing) string {
	names := make([]string, len(things))
	for i, t := range things {
		names[i] = t.Title
	}
	return strings.Join(names, " ")
}
