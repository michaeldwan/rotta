package db

import (
	"encoding/json"
	"errors"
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
		Type: ThingTypeWork, Title: title, Body: title + " body",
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
	if err != nil {
		t.Fatalf("CreateEdge: %v", err)
	}
	if edge.SourceID != a.ID || edge.TargetID != b.ID || edge.Type != "blocks" {
		t.Errorf("edge = %+v", edge)
	}
	if edge.Reason != "needs b first" {
		t.Errorf("reason = %q", edge.Reason)
	}
	if edge.CreatedAt == "" {
		t.Error("created_at empty")
	}
}

func TestCreateEdgeInvalidType(t *testing.T) {
	_, conn := connForTest(t)
	a := mkThing(t, conn, "a")
	b := mkThing(t, conn, "b")
	_, err := CreateEdge(conn, a.ID, b.ID, CreateEdgeParams{Type: "bogus"})
	if err == nil {
		t.Fatal("expected error for invalid edge type")
	}
}

func TestCreateEdgeSelfLoop(t *testing.T) {
	_, conn := connForTest(t)
	a := mkThing(t, conn, "a")
	_, err := CreateEdge(conn, a.ID, a.ID, CreateEdgeParams{Type: "relates_to"})
	if err == nil {
		t.Fatal("expected error for self-edge")
	}
}

func TestCreateEdgeMissingThing(t *testing.T) {
	_, conn := connForTest(t)
	a := mkThing(t, conn, "a")
	_, err := CreateEdge(conn, a.ID, "does-not-exist", CreateEdgeParams{Type: "blocks"})
	if err == nil {
		t.Fatal("expected FK violation")
	}
}

func TestEdgeCascadeOnThingDelete(t *testing.T) {
	_, conn := connForTest(t)
	a := mkThing(t, conn, "a")
	b := mkThing(t, conn, "b")
	if _, err := CreateEdge(conn, a.ID, b.ID, CreateEdgeParams{Type: "blocks"}); err != nil {
		t.Fatalf("CreateEdge: %v", err)
	}
	if err := Exec(conn, "DELETE FROM things WHERE id = ?", b.ID); err != nil {
		t.Fatalf("DELETE: %v", err)
	}
	edges, err := GetEdges(conn, a.ID)
	if err != nil {
		t.Fatalf("GetEdges: %v", err)
	}
	if edges != nil {
		t.Errorf("expected no edges after cascade; got %+v", edges)
	}
}

func TestCycleRejectChildOf(t *testing.T) {
	_, conn := connForTest(t)
	a := mkThing(t, conn, "a")
	b := mkThing(t, conn, "b")
	c := mkThing(t, conn, "c")

	if _, err := CreateEdge(conn, a.ID, b.ID, CreateEdgeParams{Type: "child_of"}); err != nil {
		t.Fatalf("a child_of b: %v", err)
	}
	if _, err := CreateEdge(conn, b.ID, c.ID, CreateEdgeParams{Type: "child_of"}); err != nil {
		t.Fatalf("b child_of c: %v", err)
	}
	_, err := CreateEdge(conn, c.ID, a.ID, CreateEdgeParams{Type: "child_of"})
	if err == nil {
		t.Fatal("expected cycle rejection")
	}
}

func TestCycleRejectBlocks(t *testing.T) {
	_, conn := connForTest(t)
	a := mkThing(t, conn, "a")
	b := mkThing(t, conn, "b")
	if _, err := CreateEdge(conn, a.ID, b.ID, CreateEdgeParams{Type: "blocks"}); err != nil {
		t.Fatalf("a blocks b: %v", err)
	}
	_, err := CreateEdge(conn, b.ID, a.ID, CreateEdgeParams{Type: "blocks"})
	if err == nil {
		t.Fatal("expected cycle rejection for blocks")
	}
}

func TestCycleAllowedRelatesTo(t *testing.T) {
	_, conn := connForTest(t)
	a := mkThing(t, conn, "a")
	b := mkThing(t, conn, "b")
	if _, err := CreateEdge(conn, a.ID, b.ID, CreateEdgeParams{Type: "relates_to"}); err != nil {
		t.Fatalf("a relates_to b: %v", err)
	}
	if _, err := CreateEdge(conn, b.ID, a.ID, CreateEdgeParams{Type: "relates_to"}); err != nil {
		t.Fatalf("b relates_to a: %v", err)
	}
}

func TestSeqAutoAssigned(t *testing.T) {
	_, conn := connForTest(t)
	parent := mkThing(t, conn, "p")
	c1 := mkThing(t, conn, "c1")
	c2 := mkThing(t, conn, "c2")
	c3 := mkThing(t, conn, "c3")

	for _, c := range []string{c1.ID, c2.ID, c3.ID} {
		if _, err := CreateEdge(conn, c, parent.ID, CreateEdgeParams{Type: "child_of"}); err != nil {
			t.Fatalf("link %s: %v", c, err)
		}
	}

	check := func(thingID string, want int) {
		t.Helper()
		props, _ := GetProperties(conn, thingID)
		got, err := strconv.Atoi(string(props["seq"]))
		if err != nil {
			t.Fatalf("seq for %s = %s: %v", thingID, props["seq"], err)
		}
		if got != want {
			t.Errorf("%s seq = %d, want %d", thingID, got, want)
		}
	}
	check(c1.ID, 1000)
	check(c2.ID, 2000)
	check(c3.ID, 3000)
}

func TestSeqNotClobbered(t *testing.T) {
	_, conn := connForTest(t)
	parent := mkThing(t, conn, "p")
	child := mkThing(t, conn, "c")

	if err := SetProperty(conn, child.ID, "seq", json.RawMessage("42")); err != nil {
		t.Fatalf("SetProperty: %v", err)
	}
	if _, err := CreateEdge(conn, child.ID, parent.ID, CreateEdgeParams{Type: "child_of"}); err != nil {
		t.Fatalf("CreateEdge: %v", err)
	}
	props, _ := GetProperties(conn, child.ID)
	if string(props["seq"]) != "42" {
		t.Errorf("seq = %s, want 42", props["seq"])
	}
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
		if _, err := CreateEdge(conn, c, parent.ID, CreateEdgeParams{Type: "child_of"}); err != nil {
			t.Fatalf("link: %v", err)
		}
	}

	got, err := GetChildren(conn, parent.ID)
	if err != nil {
		t.Fatalf("GetChildren: %v", err)
	}
	if len(got) != 3 {
		t.Fatalf("got %d children, want 3", len(got))
	}
	want := []string{c3.ID, c1.ID, c2.ID}
	for i, w := range want {
		if got[i].ID != w {
			t.Errorf("child[%d] = %s, want %s", i, got[i].ID, w)
		}
	}
}

func TestGetChildrenExcludesDeletedEdges(t *testing.T) {
	_, conn := connForTest(t)
	parent := mkThing(t, conn, "p")
	c1 := mkThing(t, conn, "c1")
	c2 := mkThing(t, conn, "c2")

	if _, err := CreateEdge(conn, c1.ID, parent.ID, CreateEdgeParams{Type: "child_of"}); err != nil {
		t.Fatalf("link c1: %v", err)
	}
	if _, err := CreateEdge(conn, c2.ID, parent.ID, CreateEdgeParams{Type: "child_of"}); err != nil {
		t.Fatalf("link c2: %v", err)
	}
	if _, err := DeleteEdge(conn, c1.ID, parent.ID, "child_of", ""); err != nil {
		t.Fatalf("unlink c1: %v", err)
	}

	got, err := GetChildren(conn, parent.ID)
	if err != nil {
		t.Fatalf("GetChildren: %v", err)
	}
	if len(got) != 1 || got[0].ID != c2.ID {
		ids := make([]string, len(got))
		for i, g := range got {
			ids[i] = g.ID
		}
		t.Errorf("children = %v, want [%s]", ids, c2.ID)
	}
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
	if err != nil {
		t.Fatalf("GetEdges: %v", err)
	}
	if edges == nil {
		t.Fatal("expected edges, got nil")
	}
	if got := edges.Outgoing["child_of"]; len(got) != 1 || got[0].ID != b.ID || got[0].Title != "b" || got[0].Status != "planned" {
		t.Errorf("outgoing child_of = %+v", got)
	}
	if got := edges.Outgoing["blocks"]; len(got) != 1 || got[0].ID != c.ID || got[0].Title != "c" {
		t.Errorf("outgoing blocks = %+v", got)
	}
	if got := edges.Incoming["relates_to"]; len(got) != 1 || got[0].ID != c.ID || got[0].Title != "c" {
		t.Errorf("incoming relates_to = %+v", got)
	}
}

func TestDeleteEdge(t *testing.T) {
	_, conn := connForTest(t)
	a := mkThing(t, conn, "a")
	b := mkThing(t, conn, "b")
	_, _ = CreateEdge(conn, a.ID, b.ID, CreateEdgeParams{Type: "blocks"})

	edge, err := DeleteEdge(conn, a.ID, b.ID, "blocks", "")
	if err != nil {
		t.Fatalf("DeleteEdge: %v", err)
	}
	if edge.SourceID != a.ID || edge.TargetID != b.ID || edge.Type != "blocks" {
		t.Errorf("returned edge = %+v, want source=%s target=%s type=blocks", edge, a.ID, b.ID)
	}
	edges, _ := GetEdges(conn, a.ID)
	if edges != nil {
		t.Errorf("expected no edges, got %+v", edges)
	}
	_, err = DeleteEdge(conn, a.ID, b.ID, "blocks", "")
	if err == nil {
		t.Error("delete absent edge: expected error, got nil")
	}
	var enfe *EdgeNotFoundError
	if !errors.As(err, &enfe) {
		t.Errorf("expected EdgeNotFoundError, got %T: %v", err, err)
	}
}

func TestGetThingPopulatesEdges(t *testing.T) {
	_, conn := connForTest(t)
	a := mkThing(t, conn, "a")
	b := mkThing(t, conn, "b")
	_, _ = CreateEdge(conn, a.ID, b.ID, CreateEdgeParams{Type: "blocks"})

	got, err := GetThing(conn, a.ID)
	if err != nil {
		t.Fatalf("GetThing: %v", err)
	}
	if got.Edges == nil || len(got.Edges.Outgoing["blocks"]) != 1 {
		t.Errorf("edges not populated: %+v", got.Edges)
	}
}

func TestAddressesEdgeSurfacing(t *testing.T) {
	_, conn := connForTest(t)
	plan, err := CreateThing(conn, CreateParams{Type: ThingTypeWork, Title: "plan"})
	require.NoError(t, err)
	issue, err := CreateThing(conn, CreateParams{Type: ThingTypeWork, Title: "issue"})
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

	_, err = DeleteEdge(conn, plan.ID, issue.ID, "addresses", "")
	require.NoError(t, err)
	planEdges, err = GetEdges(conn, plan.ID)
	require.NoError(t, err)
	assert.Nil(t, planEdges)
}

func TestContributesToEdgeSurfacing(t *testing.T) {
	_, conn := connForTest(t)
	milestone, err := CreateThing(conn, CreateParams{Type: ThingTypeWork, Title: "milestone"})
	require.NoError(t, err)
	task, err := CreateThing(conn, CreateParams{Type: ThingTypeWork, Title: "task"})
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
	if err != nil {
		t.Fatalf("ListThings: %v", err)
	}
	for _, th := range got {
		if th.Edges != nil {
			t.Errorf("list thing %s has edges populated: %+v", th.ID, th.Edges)
		}
	}
}
