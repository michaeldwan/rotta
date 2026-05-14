package db

import (
	"testing"

	"zombiezen.com/go/sqlite"
)

func setStatus(t *testing.T, conn *sqlite.Conn, id, status string) {
	t.Helper()
	if _, err := UpdateThing(conn, id, UpdateParams{Status: &status}); err != nil {
		t.Fatalf("set status %s on %s: %v", status, id, err)
	}
}

func TestNextActionableSeqOrder(t *testing.T) {
	_, conn := connForTest(t)
	plan := mkPlan(t, conn, "p", "")
	a := mkThing(t, conn, "a")
	b := mkThing(t, conn, "b")
	c := mkThing(t, conn, "c")
	link(t, conn, a.ID, plan.ID, "child_of") // seq 1000
	link(t, conn, b.ID, plan.ID, "child_of") // seq 2000
	link(t, conn, c.ID, plan.ID, "child_of") // seq 3000

	got, err := NextActionable(conn, plan.ID)
	if err != nil {
		t.Fatalf("next: %v", err)
	}
	if got == nil || got.ID != a.ID {
		t.Errorf("got %+v, want %s", got, a.ID)
	}
}

func TestNextActionableBlockerSkipped(t *testing.T) {
	_, conn := connForTest(t)
	plan := mkPlan(t, conn, "p", "")
	a := mkThing(t, conn, "a")
	b := mkThing(t, conn, "b")
	link(t, conn, a.ID, plan.ID, "child_of") // seq 1000
	link(t, conn, b.ID, plan.ID, "child_of") // seq 2000
	// b blocks a → a is unactionable until b is done.
	if _, err := CreateEdge(conn, b.ID, a.ID, CreateEdgeParams{Type: "blocks"}); err != nil {
		t.Fatalf("blocks: %v", err)
	}

	got, err := NextActionable(conn, plan.ID)
	if err != nil {
		t.Fatalf("next: %v", err)
	}
	if got == nil || got.ID != b.ID {
		t.Fatalf("got %+v, want %s", got, b.ID)
	}

	// Finish b → a becomes actionable.
	setStatus(t, conn, b.ID, "done")
	got, err = NextActionable(conn, plan.ID)
	if err != nil {
		t.Fatalf("next: %v", err)
	}
	if got == nil || got.ID != a.ID {
		t.Errorf("got %+v, want %s after blocker done", got, a.ID)
	}
}

func TestNextActionableActiveAndDoneSkipped(t *testing.T) {
	_, conn := connForTest(t)
	plan := mkPlan(t, conn, "p", "")
	a := mkThing(t, conn, "a")
	b := mkThing(t, conn, "b")
	c := mkThing(t, conn, "c")
	link(t, conn, a.ID, plan.ID, "child_of")
	link(t, conn, b.ID, plan.ID, "child_of")
	link(t, conn, c.ID, plan.ID, "child_of")
	setStatus(t, conn, a.ID, "done")
	setStatus(t, conn, b.ID, "active")

	got, err := NextActionable(conn, plan.ID)
	if err != nil {
		t.Fatalf("next: %v", err)
	}
	if got == nil || got.ID != c.ID {
		t.Errorf("got %+v, want %s (only open one)", got, c.ID)
	}
}

func TestNextActionableScopeFilter(t *testing.T) {
	_, conn := connForTest(t)
	plan1 := mkPlan(t, conn, "p1", "")
	plan2 := mkPlan(t, conn, "p2", "")
	a := mkThing(t, conn, "a")
	b := mkThing(t, conn, "b")
	link(t, conn, a.ID, plan1.ID, "child_of")
	link(t, conn, b.ID, plan2.ID, "child_of")

	got, err := NextActionable(conn, plan1.ID)
	if err != nil {
		t.Fatalf("next: %v", err)
	}
	if got == nil || got.ID != a.ID {
		t.Errorf("got %+v, want %s", got, a.ID)
	}

	got, err = NextActionable(conn, plan2.ID)
	if err != nil {
		t.Fatalf("next: %v", err)
	}
	if got == nil || got.ID != b.ID {
		t.Errorf("got %+v, want %s", got, b.ID)
	}
}

func TestNextActionableNone(t *testing.T) {
	_, conn := connForTest(t)
	plan := mkPlan(t, conn, "p", "")
	a := mkThing(t, conn, "a")
	link(t, conn, a.ID, plan.ID, "child_of")
	setStatus(t, conn, a.ID, "done")

	got, err := NextActionable(conn, plan.ID)
	if err != nil {
		t.Fatalf("next: %v", err)
	}
	if got != nil {
		t.Errorf("got %+v, want nil", got)
	}
}

func TestNextActionableNoScopeGlobal(t *testing.T) {
	_, conn := connForTest(t)
	a := mkThing(t, conn, "a") // global, no parent
	got, err := NextActionable(conn, "")
	if err != nil {
		t.Fatalf("next: %v", err)
	}
	if got == nil || got.ID != a.ID {
		t.Errorf("got %+v, want %s", got, a.ID)
	}
}

func TestNextActionableScopeDeep(t *testing.T) {
	_, conn := connForTest(t)
	plan := mkPlan(t, conn, "p", "")
	mid := mkThing(t, conn, "mid")
	leaf := mkThing(t, conn, "leaf")
	link(t, conn, mid.ID, plan.ID, "child_of")
	link(t, conn, leaf.ID, mid.ID, "child_of")
	setStatus(t, conn, mid.ID, "active")

	got, err := NextActionable(conn, plan.ID)
	if err != nil {
		t.Fatalf("next: %v", err)
	}
	if got == nil || got.ID != leaf.ID {
		t.Errorf("got %+v, want %s (descendant)", got, leaf.ID)
	}
}
