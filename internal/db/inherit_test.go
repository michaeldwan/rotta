package db

import (
	"encoding/json"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"zombiezen.com/go/sqlite"
)

func mkPlan(t *testing.T, conn *sqlite.Conn, title, body string) Thing {
	t.Helper()
	// Planned + outcome: an actionable container that collapses its ready
	// children beneath it (the ancestor branch in ListReady requires status
	// planned|active). Tests wanting a non-actionable container create an
	// observed plan directly.
	thing, err := CreateThing(conn, CreateParams{
		Type:    ThingTypeWork,
		Title:   title,
		Body:    body,
		Status:  "planned",
		Outcome: title + " outcome",
	})
	if err != nil {
		t.Fatalf("create plan: %v", err)
	}
	return thing
}

func link(t *testing.T, conn *sqlite.Conn, source, target, edgeType string) {
	t.Helper()
	if _, err := CreateEdge(conn, source, target, CreateEdgeParams{Type: edgeType}); err != nil {
		t.Fatalf("link %s -%s-> %s: %v", source, edgeType, target, err)
	}
}

func TestWalkPlanAncestorsDirect(t *testing.T) {
	_, conn := connForTest(t)
	plan := mkPlan(t, conn, "p", "plan body")
	task := mkThing(t, conn, "task")
	link(t, conn, task.ID, plan.ID, "child_of")

	got, err := WalkPlanAncestors(conn, task.ID)
	if err != nil {
		t.Fatalf("walk: %v", err)
	}
	if len(got) != 1 || got[0].ID != plan.ID || got[0].Body != "plan body" {
		t.Fatalf("got %+v", got)
	}
}

func TestWalkPlanAncestorsMultiLevel(t *testing.T) {
	_, conn := connForTest(t)
	plan := mkPlan(t, conn, "p", "plan body")
	task := mkThing(t, conn, "task")
	sub := mkThing(t, conn, "sub")
	link(t, conn, task.ID, plan.ID, "child_of")
	link(t, conn, sub.ID, task.ID, "child_of")

	// Both ancestors inherit, nearest-first: the intermediate task is itself a
	// container (it has a child_of child), then the plan above it.
	got, err := WalkPlanAncestors(conn, sub.ID)
	if err != nil {
		t.Fatalf("walk: %v", err)
	}
	if len(got) != 2 || got[0].ID != task.ID || got[1].ID != plan.ID {
		t.Fatalf("got %+v, want [task, plan]", got)
	}
}

func TestWalkPlanAncestorsTwoPlans(t *testing.T) {
	_, conn := connForTest(t)
	outer := mkPlan(t, conn, "outer", "outer body")
	inner := mkPlan(t, conn, "inner", "inner body")
	task := mkThing(t, conn, "task")
	link(t, conn, inner.ID, outer.ID, "child_of")
	link(t, conn, task.ID, inner.ID, "child_of")

	got, err := WalkPlanAncestors(conn, task.ID)
	if err != nil {
		t.Fatalf("walk: %v", err)
	}
	if len(got) != 2 {
		t.Fatalf("got %d, want 2: %+v", len(got), got)
	}
	if got[0].ID != inner.ID || got[1].ID != outer.ID {
		t.Errorf("order = [%s, %s], want [%s, %s]", got[0].ID, got[1].ID, inner.ID, outer.ID)
	}
}

func TestWalkPlanAncestorsRelatesToIgnored(t *testing.T) {
	_, conn := connForTest(t)
	plan := mkPlan(t, conn, "p", "plan body")
	task := mkThing(t, conn, "task")
	link(t, conn, task.ID, plan.ID, "relates_to")

	got, err := WalkPlanAncestors(conn, task.ID)
	if err != nil {
		t.Fatalf("walk: %v", err)
	}
	if len(got) != 0 {
		t.Errorf("got %+v, want empty (relates_to should not inherit)", got)
	}
}

func TestWalkPlanAncestorsIncludesAnyChildOfAncestor(t *testing.T) {
	// Post type-collapse there is no "plan" type: any work with a child_of
	// child is a container and its body inherits. A plain-work ancestor is
	// therefore returned (the old type='plan' filter is gone).
	_, conn := connForTest(t)
	root := mkThing(t, conn, "root") // ordinary work, no subtype
	task := mkThing(t, conn, "task")
	link(t, conn, task.ID, root.ID, "child_of")

	got, err := WalkPlanAncestors(conn, task.ID)
	if err != nil {
		t.Fatalf("walk: %v", err)
	}
	if len(got) != 1 || got[0].ID != root.ID {
		t.Errorf("got %+v, want [%s] (every child_of ancestor inherits)", got, root.ID)
	}
}

func TestWalkPlanAncestorsNoParent(t *testing.T) {
	_, conn := connForTest(t)
	task := mkThing(t, conn, "task")
	got, err := WalkPlanAncestors(conn, task.ID)
	if err != nil {
		t.Fatalf("walk: %v", err)
	}
	if len(got) != 0 {
		t.Errorf("got %+v, want empty", got)
	}
}

// A comment partitions by child_of depth: a thing's OWN comment (depth 0) is
// returned by GetOwnComments; an ancestor's comment (depth >= 1) inherits down
// to every descendant via GetAncestorComments. Provenance rides in the comment's
// typed columns (created_by/session) on both paths.
func TestGetOwnAndAncestorComments(t *testing.T) {
	_, conn := connForTest(t)
	plan := mkPlan(t, conn, "p", "plan body")
	task := mkThing(t, conn, "task")
	link(t, conn, task.ID, plan.ID, "child_of")

	// Seed provenance the CLI layer would normally stamp, so we can assert the
	// queries hydrate properties (created_by/session) onto the returned rows.
	prov := map[string]json.RawMessage{"created_by": json.RawMessage(`"tester"`), "session": json.RawMessage(`"sess1234"`)}
	planNote, err := CreateComment(conn, CreateParams{Body: "use the 3 test files", Properties: prov}, []string{plan.ID})
	require.NoError(t, err)
	taskNote, err := CreateComment(conn, CreateParams{Body: "xyz blocks abc", Properties: prov}, []string{task.ID})
	require.NoError(t, err)

	// Plan: its own comment, no ancestors.
	planOwn, err := GetOwnComments(conn, plan.ID)
	require.NoError(t, err)
	require.Len(t, planOwn, 1)
	assert.Equal(t, planNote.ID, planOwn[0].ID)
	assert.Equal(t, "tester", planOwn[0].CreatedBy, "provenance carried on own comments")
	assert.Equal(t, "sess1234", planOwn[0].Session, "session carried on own comments")
	planAncestors, err := GetAncestorComments(conn, plan.ID)
	require.NoError(t, err)
	assert.Empty(t, planAncestors)

	// Task: its own comment via GetOwnComments; the plan's comment inherits via
	// GetAncestorComments (not in own).
	taskOwn, err := GetOwnComments(conn, task.ID)
	require.NoError(t, err)
	require.Len(t, taskOwn, 1)
	assert.Equal(t, taskNote.ID, taskOwn[0].ID)
	taskAncestors, err := GetAncestorComments(conn, task.ID)
	require.NoError(t, err)
	require.Len(t, taskAncestors, 1)
	assert.Equal(t, planNote.ID, taskAncestors[0].ID, "ancestor comment inherits down child_of")
	assert.Equal(t, "tester", taskAncestors[0].CreatedBy, "provenance carried on inherited comments")
}

// A floating comment (no targets) is neither own nor inherited anywhere.
func TestGetCommentsFloatingExcluded(t *testing.T) {
	_, conn := connForTest(t)
	task := mkThing(t, conn, "task")
	_, err := CreateComment(conn, CreateParams{Body: "a floating process note"}, nil)
	require.NoError(t, err)

	own, err := GetOwnComments(conn, task.ID)
	require.NoError(t, err)
	assert.Empty(t, own)
	ancestors, err := GetAncestorComments(conn, task.ID)
	require.NoError(t, err)
	assert.Empty(t, ancestors)
}

func TestGetSiblings(t *testing.T) {
	_, conn := connForTest(t)
	plan := mkPlan(t, conn, "p", "")
	a := mkThing(t, conn, "a")
	b := mkThing(t, conn, "b")
	c := mkThing(t, conn, "c")
	link(t, conn, a.ID, plan.ID, "child_of") // seq 1000
	link(t, conn, b.ID, plan.ID, "child_of") // seq 2000
	link(t, conn, c.ID, plan.ID, "child_of") // seq 3000

	got, err := GetSiblings(conn, b.ID)
	if err != nil {
		t.Fatalf("siblings: %v", err)
	}
	if len(got) != 2 {
		t.Fatalf("got %d, want 2: %+v", len(got), got)
	}
	if got[0].ID != a.ID || got[1].ID != c.ID {
		t.Errorf("order = [%s, %s], want [%s, %s]", got[0].ID, got[1].ID, a.ID, c.ID)
	}
}

func TestGetSiblingsNoParent(t *testing.T) {
	_, conn := connForTest(t)
	task := mkThing(t, conn, "task")
	got, err := GetSiblings(conn, task.ID)
	if err != nil {
		t.Fatalf("siblings: %v", err)
	}
	if len(got) != 0 {
		t.Errorf("got %+v, want empty", got)
	}
}

func TestGetSiblingsDedupAcrossParents(t *testing.T) {
	_, conn := connForTest(t)
	p1 := mkPlan(t, conn, "p1", "")
	p2 := mkPlan(t, conn, "p2", "")
	self := mkThing(t, conn, "self")
	shared := mkThing(t, conn, "shared")
	link(t, conn, self.ID, p1.ID, "child_of")
	link(t, conn, self.ID, p2.ID, "child_of")
	link(t, conn, shared.ID, p1.ID, "child_of")
	link(t, conn, shared.ID, p2.ID, "child_of")

	got, err := GetSiblings(conn, self.ID)
	if err != nil {
		t.Fatalf("siblings: %v", err)
	}
	if len(got) != 1 || got[0].ID != shared.ID {
		t.Errorf("got %+v, want one entry %s", got, shared.ID)
	}
}
