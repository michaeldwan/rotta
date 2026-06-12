package db

import (
	"testing"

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
