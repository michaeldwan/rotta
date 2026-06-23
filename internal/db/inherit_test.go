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
	require.NoError(t, err, "create plan")
	return thing
}

func link(t *testing.T, conn *sqlite.Conn, source, target string, edgeType EdgeType) {
	t.Helper()
	_, err := CreateEdge(conn, source, target, CreateEdgeParams{Type: edgeType})
	require.NoError(t, err, "link %s -%s-> %s", source, edgeType, target)
}

func TestWalkPlanAncestorsDirect(t *testing.T) {
	_, conn := connForTest(t)
	plan := mkPlan(t, conn, "p", "plan body")
	task := mkThing(t, conn, "task")
	link(t, conn, task.ID, plan.ID, "child_of")

	got, err := WalkPlanAncestors(conn, task.ID)
	require.NoError(t, err, "walk")
	require.Len(t, got, 1)
	assert.Equal(t, plan.ID, got[0].ID)
	assert.Equal(t, "plan body", got[0].Body)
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
	require.NoError(t, err, "walk")
	require.Len(t, got, 2, "want [task, plan]")
	assert.Equal(t, task.ID, got[0].ID, "want [task, plan]")
	assert.Equal(t, plan.ID, got[1].ID, "want [task, plan]")
}

func TestWalkPlanAncestorsTwoPlans(t *testing.T) {
	_, conn := connForTest(t)
	outer := mkPlan(t, conn, "outer", "outer body")
	inner := mkPlan(t, conn, "inner", "inner body")
	task := mkThing(t, conn, "task")
	link(t, conn, inner.ID, outer.ID, "child_of")
	link(t, conn, task.ID, inner.ID, "child_of")

	got, err := WalkPlanAncestors(conn, task.ID)
	require.NoError(t, err, "walk")
	require.Len(t, got, 2)
	assert.Equal(t, inner.ID, got[0].ID, "order")
	assert.Equal(t, outer.ID, got[1].ID, "order")
}

func TestWalkPlanAncestorsRelatesToIgnored(t *testing.T) {
	_, conn := connForTest(t)
	plan := mkPlan(t, conn, "p", "plan body")
	task := mkThing(t, conn, "task")
	link(t, conn, task.ID, plan.ID, "relates_to")

	got, err := WalkPlanAncestors(conn, task.ID)
	require.NoError(t, err, "walk")
	assert.Empty(t, got, "want empty (relates_to should not inherit)")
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
	require.NoError(t, err, "walk")
	require.Len(t, got, 1, "want [%s] (every child_of ancestor inherits)", root.ID)
	assert.Equal(t, root.ID, got[0].ID, "every child_of ancestor inherits")
}

func TestWalkPlanAncestorsNoParent(t *testing.T) {
	_, conn := connForTest(t)
	task := mkThing(t, conn, "task")
	got, err := WalkPlanAncestors(conn, task.ID)
	require.NoError(t, err, "walk")
	assert.Empty(t, got, "want empty")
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
	planNote, err := CreateComment(conn, CreateCommentParams{Body: "use the 3 test files", Properties: prov}, []string{plan.ID})
	require.NoError(t, err)
	taskNote, err := CreateComment(conn, CreateCommentParams{Body: "xyz blocks abc", Properties: prov}, []string{task.ID})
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
	_, err := CreateComment(conn, CreateCommentParams{Body: "a floating process note"}, nil)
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
	link(t, conn, a.ID, plan.ID, "child_of")
	link(t, conn, b.ID, plan.ID, "child_of")
	link(t, conn, c.ID, plan.ID, "child_of")

	// Same priority and same creation millisecond, so siblings fall back to the
	// id tiebreak — arbitrary but deterministic. Expect (created_at, id) order.
	got, err := GetSiblings(conn, b.ID)
	require.NoError(t, err, "siblings")
	require.Len(t, got, 2)
	want := orderedIDs(a, c)
	assert.Equal(t, want[0], got[0].ID, "order")
	assert.Equal(t, want[1], got[1].ID, "order")
}

func TestGetSiblingsNoParent(t *testing.T) {
	_, conn := connForTest(t)
	task := mkThing(t, conn, "task")
	got, err := GetSiblings(conn, task.ID)
	require.NoError(t, err, "siblings")
	assert.Empty(t, got, "want empty")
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
	require.NoError(t, err, "siblings")
	require.Len(t, got, 1, "want one entry %s", shared.ID)
	assert.Equal(t, shared.ID, got[0].ID, "want one entry %s", shared.ID)
}
