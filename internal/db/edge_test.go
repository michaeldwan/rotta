package db

import (
	"encoding/json"
	"strconv"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"zombiezen.com/go/sqlite"
)

func mkThing(t *testing.T, conn *sqlite.Conn, title string) Thing {
	t.Helper()
	// Default to a planned thing with an outcome — the canonical "ready" leaf
	// under the status-progression model, so ready tests can rely on it being a
	// viable candidate. Tests that care about observed/blocked behavior set
	// status explicitly or call CreateThing directly.
	thing, err := CreateThing(conn, CreateParams{
		Type: string(ThingTypeWork), Title: title, Body: title + " body",
		Status: "planned", Outcome: title + " outcome",
	})
	require.NoErrorf(t, err, "CreateThing(%s)", title)
	return thing
}

func TestCreateEdge(t *testing.T) {
	_, conn := connForTest(t)
	a := mkThing(t, conn, "a")
	b := mkThing(t, conn, "b")

	edge, err := CreateEdge(conn, a.ID, b.ID, CreateEdgeParams{Type: "blocks", Reason: "needs b first"})
	require.NoError(t, err)
	assert.Equal(t, a.ID, edge.SourceID)
	assert.Equal(t, b.ID, edge.TargetID)
	assert.Equal(t, "blocks", edge.Type)
	assert.Equal(t, "needs b first", edge.Reason)
	assert.NotEmpty(t, edge.CreatedAt, "created_at empty")
}

func TestCreateEdgeInvalidType(t *testing.T) {
	_, conn := connForTest(t)
	a := mkThing(t, conn, "a")
	b := mkThing(t, conn, "b")
	_, err := CreateEdge(conn, a.ID, b.ID, CreateEdgeParams{Type: "bogus"})
	require.Error(t, err, "expected error for invalid edge type")
}

func TestCreateEdgeSelfLoop(t *testing.T) {
	_, conn := connForTest(t)
	a := mkThing(t, conn, "a")
	_, err := CreateEdge(conn, a.ID, a.ID, CreateEdgeParams{Type: "relates_to"})
	require.Error(t, err, "expected error for self-edge")
}

func TestCreateEdgeMissingThing(t *testing.T) {
	_, conn := connForTest(t)
	a := mkThing(t, conn, "a")
	_, err := CreateEdge(conn, a.ID, "does-not-exist", CreateEdgeParams{Type: "blocks"})
	require.Error(t, err, "expected FK violation")
}

func TestEdgeCascadeOnThingDelete(t *testing.T) {
	_, conn := connForTest(t)
	a := mkThing(t, conn, "a")
	b := mkThing(t, conn, "b")
	_, err := CreateEdge(conn, a.ID, b.ID, CreateEdgeParams{Type: "blocks"})
	require.NoError(t, err)
	require.NoError(t, Exec(conn, "DELETE FROM things WHERE id = ?", b.ID))
	edges, err := GetEdges(conn, a.ID)
	require.NoError(t, err)
	assert.Nil(t, edges, "expected no edges after cascade")
}

func TestCycleRejectChildOf(t *testing.T) {
	_, conn := connForTest(t)
	a := mkThing(t, conn, "a")
	b := mkThing(t, conn, "b")
	c := mkThing(t, conn, "c")

	_, err := CreateEdge(conn, a.ID, b.ID, CreateEdgeParams{Type: "child_of"})
	require.NoError(t, err, "a child_of b")
	_, err = CreateEdge(conn, b.ID, c.ID, CreateEdgeParams{Type: "child_of"})
	require.NoError(t, err, "b child_of c")
	_, err = CreateEdge(conn, c.ID, a.ID, CreateEdgeParams{Type: "child_of"})
	require.Error(t, err, "expected cycle rejection")
}

func TestCycleRejectBlocks(t *testing.T) {
	_, conn := connForTest(t)
	a := mkThing(t, conn, "a")
	b := mkThing(t, conn, "b")
	_, err := CreateEdge(conn, a.ID, b.ID, CreateEdgeParams{Type: "blocks"})
	require.NoError(t, err, "a blocks b")
	_, err = CreateEdge(conn, b.ID, a.ID, CreateEdgeParams{Type: "blocks"})
	require.Error(t, err, "expected cycle rejection for blocks")
}

func TestCycleAllowedRelatesTo(t *testing.T) {
	_, conn := connForTest(t)
	a := mkThing(t, conn, "a")
	b := mkThing(t, conn, "b")
	_, err := CreateEdge(conn, a.ID, b.ID, CreateEdgeParams{Type: "relates_to"})
	require.NoError(t, err, "a relates_to b")
	_, err = CreateEdge(conn, b.ID, a.ID, CreateEdgeParams{Type: "relates_to"})
	require.NoError(t, err, "b relates_to a")
}

func TestSeqAutoAssigned(t *testing.T) {
	_, conn := connForTest(t)
	parent := mkThing(t, conn, "p")
	c1 := mkThing(t, conn, "c1")
	c2 := mkThing(t, conn, "c2")
	c3 := mkThing(t, conn, "c3")

	for _, c := range []string{c1.ID, c2.ID, c3.ID} {
		_, err := CreateEdge(conn, c, parent.ID, CreateEdgeParams{Type: "child_of"})
		require.NoErrorf(t, err, "link %s", c)
	}

	check := func(thingID string, want int) {
		t.Helper()
		props, _ := GetProperties(conn, thingID)
		got, err := strconv.Atoi(string(props["seq"]))
		require.NoErrorf(t, err, "seq for %s = %s", thingID, props["seq"])
		assert.Equalf(t, want, got, "%s seq", thingID)
	}
	check(c1.ID, 1000)
	check(c2.ID, 2000)
	check(c3.ID, 3000)
}

func TestSeqNotClobbered(t *testing.T) {
	_, conn := connForTest(t)
	parent := mkThing(t, conn, "p")
	child := mkThing(t, conn, "c")

	require.NoError(t, SetProperty(conn, child.ID, "seq", json.RawMessage("42")))
	_, err := CreateEdge(conn, child.ID, parent.ID, CreateEdgeParams{Type: "child_of"})
	require.NoError(t, err)
	props, _ := GetProperties(conn, child.ID)
	assert.Equal(t, "42", string(props["seq"]))
}

func TestGetChildrenOrdering(t *testing.T) {
	_, conn := connForTest(t)
	parent := mkThing(t, conn, "p")
	c1 := mkThing(t, conn, "c1")
	c2 := mkThing(t, conn, "c2")
	c3 := mkThing(t, conn, "c3")

	_ = SetProperty(conn, c1.ID, "seq", json.RawMessage("200"))
	_ = SetProperty(conn, c2.ID, "seq", json.RawMessage("300"))
	_ = SetProperty(conn, c3.ID, "seq", json.RawMessage("100"))

	for _, c := range []string{c1.ID, c2.ID, c3.ID} {
		_, err := CreateEdge(conn, c, parent.ID, CreateEdgeParams{Type: "child_of"})
		require.NoError(t, err, "link")
	}

	got, err := GetChildren(conn, parent.ID)
	require.NoError(t, err)
	require.Len(t, got, 3)
	want := []string{c3.ID, c1.ID, c2.ID}
	for i, w := range want {
		assert.Equalf(t, w, got[i].ID, "child[%d]", i)
	}
}

func TestGetChildrenExcludesDeletedEdges(t *testing.T) {
	_, conn := connForTest(t)
	parent := mkThing(t, conn, "p")
	c1 := mkThing(t, conn, "c1")
	c2 := mkThing(t, conn, "c2")

	_, err := CreateEdge(conn, c1.ID, parent.ID, CreateEdgeParams{Type: "child_of"})
	require.NoError(t, err, "link c1")
	_, err = CreateEdge(conn, c2.ID, parent.ID, CreateEdgeParams{Type: "child_of"})
	require.NoError(t, err, "link c2")
	_, err = DeleteEdge(conn, c1.ID, parent.ID, DeleteEdgeParams{Type: "child_of"})
	require.NoError(t, err, "unlink c1")

	got, err := GetChildren(conn, parent.ID)
	require.NoError(t, err)
	require.Len(t, got, 1)
	assert.Equal(t, c2.ID, got[0].ID)
}

func TestGetChildrenPopulatesEdges(t *testing.T) {
	_, conn := connForTest(t)
	parent := mkThing(t, conn, "p")
	c1 := mkThing(t, conn, "c1")
	c2 := mkThing(t, conn, "c2")

	_, err := CreateEdge(conn, c1.ID, parent.ID, CreateEdgeParams{Type: "child_of"})
	require.NoError(t, err, "link c1")
	_, err = CreateEdge(conn, c2.ID, c1.ID, CreateEdgeParams{Type: "blocks"})
	require.NoError(t, err, "c2 blocks c1")

	children, err := GetChildren(conn, parent.ID)
	require.NoError(t, err)
	require.Len(t, children, 1)

	child := children[0]
	require.NotNil(t, child.Edges, "child edges not populated")
	require.Len(t, child.Edges.Incoming["blocks"], 1, "expected incoming blocks edge")
	assert.Equal(t, c2.ID, child.Edges.Incoming["blocks"][0].ID)
}

func TestGetEdgesGrouping(t *testing.T) {
	_, conn := connForTest(t)
	a := mkThing(t, conn, "a")
	b := mkThing(t, conn, "b")
	c := mkThing(t, conn, "c")

	_, _ = CreateEdge(conn, a.ID, b.ID, CreateEdgeParams{Type: "child_of"})
	_, _ = CreateEdge(conn, a.ID, c.ID, CreateEdgeParams{Type: "blocks"})
	_, _ = CreateEdge(conn, c.ID, a.ID, CreateEdgeParams{Type: "relates_to"})

	edges, err := GetEdges(conn, a.ID)
	require.NoError(t, err)
	require.NotNil(t, edges, "expected edges, got nil")

	gotChildOf := edges.Outgoing["child_of"]
	require.Len(t, gotChildOf, 1, "outgoing child_of")
	assert.Equal(t, b.ID, gotChildOf[0].ID, "outgoing child_of")
	assert.Equal(t, "b", gotChildOf[0].Title, "outgoing child_of")
	assert.Equal(t, "planned", gotChildOf[0].Status, "outgoing child_of")

	gotBlocks := edges.Outgoing["blocks"]
	require.Len(t, gotBlocks, 1, "outgoing blocks")
	assert.Equal(t, c.ID, gotBlocks[0].ID, "outgoing blocks")
	assert.Equal(t, "c", gotBlocks[0].Title, "outgoing blocks")

	gotRelates := edges.Incoming["relates_to"]
	require.Len(t, gotRelates, 1, "incoming relates_to")
	assert.Equal(t, c.ID, gotRelates[0].ID, "incoming relates_to")
	assert.Equal(t, "c", gotRelates[0].Title, "incoming relates_to")
}

func TestDeleteEdge(t *testing.T) {
	_, conn := connForTest(t)
	a := mkThing(t, conn, "a")
	b := mkThing(t, conn, "b")
	_, _ = CreateEdge(conn, a.ID, b.ID, CreateEdgeParams{Type: "blocks"})

	edge, err := DeleteEdge(conn, a.ID, b.ID, DeleteEdgeParams{Type: "blocks"})
	require.NoError(t, err)
	assert.Equal(t, a.ID, edge.SourceID)
	assert.Equal(t, b.ID, edge.TargetID)
	assert.Equal(t, "blocks", edge.Type)
	edges, _ := GetEdges(conn, a.ID)
	assert.Nil(t, edges, "expected no edges")
	_, err = DeleteEdge(conn, a.ID, b.ID, DeleteEdgeParams{Type: "blocks"})
	assert.Error(t, err, "delete absent edge: expected error, got nil")
	var enfe *EdgeNotFoundError
	assert.ErrorAs(t, err, &enfe)
}

func TestGetThingPopulatesEdges(t *testing.T) {
	_, conn := connForTest(t)
	a := mkThing(t, conn, "a")
	b := mkThing(t, conn, "b")
	_, _ = CreateEdge(conn, a.ID, b.ID, CreateEdgeParams{Type: "blocks"})

	got, err := GetThing(conn, a.ID)
	require.NoError(t, err)
	require.NotNil(t, got.Edges, "edges not populated")
	assert.Len(t, got.Edges.Outgoing["blocks"], 1, "edges not populated")
}

func TestAddressesEdgeSurfacing(t *testing.T) {
	_, conn := connForTest(t)
	plan, err := CreateThing(conn, CreateParams{Type: string(ThingTypeWork), Title: "plan"})
	require.NoError(t, err)
	issue, err := CreateThing(conn, CreateParams{Type: string(ThingTypeWork), Title: "issue"})
	require.NoError(t, err)

	_, err = CreateEdge(conn, plan.ID, issue.ID, CreateEdgeParams{Type: "addresses"})
	require.NoError(t, err)

	planEdges, err := GetEdges(conn, plan.ID)
	require.NoError(t, err)
	require.NotNil(t, planEdges)
	out := planEdges.Outgoing["addresses"]
	require.Len(t, out, 1)
	assert.Equal(t, issue.ID, out[0].ID)

	issueEdges, err := GetEdges(conn, issue.ID)
	require.NoError(t, err)
	require.NotNil(t, issueEdges)
	assert.Empty(t, issueEdges.Incoming["addresses"], "incoming key should use inverse name")
	in := issueEdges.Incoming["addressed_by"]
	require.Len(t, in, 1)
	assert.Equal(t, plan.ID, in[0].ID)

	_, err = DeleteEdge(conn, plan.ID, issue.ID, DeleteEdgeParams{Type: "addresses"})
	require.NoError(t, err)
	planEdges, err = GetEdges(conn, plan.ID)
	require.NoError(t, err)
	assert.Nil(t, planEdges)
}

func TestContributesToEdgeSurfacing(t *testing.T) {
	_, conn := connForTest(t)
	milestone, err := CreateThing(conn, CreateParams{Type: string(ThingTypeWork), Title: "milestone"})
	require.NoError(t, err)
	task, err := CreateThing(conn, CreateParams{Type: string(ThingTypeWork), Title: "task"})
	require.NoError(t, err)

	_, err = CreateEdge(conn, task.ID, milestone.ID, CreateEdgeParams{Type: "contributes_to"})
	require.NoError(t, err)

	taskEdges, err := GetEdges(conn, task.ID)
	require.NoError(t, err)
	require.NotNil(t, taskEdges)
	out := taskEdges.Outgoing["contributes_to"]
	require.Len(t, out, 1)
	assert.Equal(t, milestone.ID, out[0].ID)

	milestoneEdges, err := GetEdges(conn, milestone.ID)
	require.NoError(t, err)
	require.NotNil(t, milestoneEdges)
	assert.Empty(t, milestoneEdges.Incoming["contributes_to"], "incoming key should use inverse name")
	in := milestoneEdges.Incoming["contributors"]
	require.Len(t, in, 1)
	assert.Equal(t, task.ID, in[0].ID)
}

func TestAddressesIsNotCycleChecked(t *testing.T) {
	// addresses is intentionally absent from the cycle-checked set
	// (child_of, blocks) — DB enforces no type pairing or directionality.
	_, conn := connForTest(t)
	a := mkThing(t, conn, "a")
	b := mkThing(t, conn, "b")
	_, err := CreateEdge(conn, a.ID, b.ID, CreateEdgeParams{Type: "addresses"})
	require.NoError(t, err)
	_, err = CreateEdge(conn, b.ID, a.ID, CreateEdgeParams{Type: "addresses"})
	require.NoError(t, err)
}

func TestEdgeTypeErrorMessageMentionsAddresses(t *testing.T) {
	_, conn := connForTest(t)
	a := mkThing(t, conn, "a")
	b := mkThing(t, conn, "b")
	_, err := CreateEdge(conn, a.ID, b.ID, CreateEdgeParams{Type: "bogus"})
	var ve *ValidationError
	require.ErrorAs(t, err, &ve)
	assert.Contains(t, ve.Message, "addresses")
}

func TestListThingsLeavesEdgesNil(t *testing.T) {
	_, conn := connForTest(t)
	a := mkThing(t, conn, "a")
	b := mkThing(t, conn, "b")
	_, _ = CreateEdge(conn, a.ID, b.ID, CreateEdgeParams{Type: "blocks"})

	got, err := ListThings(conn, ListParams{})
	require.NoError(t, err)
	for _, th := range got {
		assert.Nilf(t, th.Edges, "list thing %s has edges populated", th.ID)
	}
}
