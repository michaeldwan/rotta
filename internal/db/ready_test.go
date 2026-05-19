package db

import (
	"testing"

	"zombiezen.com/go/sqlite"
)

func setStatus(t *testing.T, conn *sqlite.Conn, id, status string) {
	t.Helper()
	p := UpdateParams{Status: &status}
	if isTerminalStatus(status) {
		p.Message = "test fixture: " + status
	}
	if _, err := UpdateThing(conn, id, p); err != nil {
		t.Fatalf("set status %s on %s: %v", status, id, err)
	}
}

func readyIDs(t *testing.T, conn *sqlite.Conn, scopeID string) []string {
	t.Helper()
	cs, err := ListReady(conn, scopeID)
	if err != nil {
		t.Fatalf("ListReady: %v", err)
	}
	out := make([]string, len(cs))
	for i, c := range cs {
		out[i] = c.ID
	}
	return out
}

func TestReadySeqOrderWithinParent(t *testing.T) {
	_, conn := connForTest(t)
	plan := mkPlan(t, conn, "p", "")
	a := mkThing(t, conn, "a")
	b := mkThing(t, conn, "b")
	c := mkThing(t, conn, "c")
	link(t, conn, a.ID, plan.ID, "child_of") // seq 1000
	link(t, conn, b.ID, plan.ID, "child_of") // seq 2000
	link(t, conn, c.ID, plan.ID, "child_of") // seq 3000

	got := readyIDs(t, conn, plan.ID)
	want := []string{a.ID, b.ID, c.ID}
	if !equal(got, want) {
		t.Errorf("got %v, want %v", got, want)
	}
}

func TestReadyExcludesPlans(t *testing.T) {
	_, conn := connForTest(t)
	plan := mkPlan(t, conn, "p", "")
	a := mkThing(t, conn, "a")
	link(t, conn, a.ID, plan.ID, "child_of")

	// No scope: plan would be globally ready except its type=plan excludes it.
	got := readyIDs(t, conn, "")
	for _, id := range got {
		if id == plan.ID {
			t.Errorf("plan %s should not be ready", plan.ID)
		}
	}
}

func TestReadyIncludesActive(t *testing.T) {
	_, conn := connForTest(t)
	a := mkThing(t, conn, "a")
	setStatus(t, conn, a.ID, "active")
	got := readyIDs(t, conn, "")
	if len(got) != 1 || got[0] != a.ID {
		t.Errorf("got %v, want [%s]", got, a.ID)
	}
}

func TestReadyExcludesDoneAndCanceled(t *testing.T) {
	_, conn := connForTest(t)
	a := mkThing(t, conn, "a")
	b := mkThing(t, conn, "b")
	c := mkThing(t, conn, "c")
	setStatus(t, conn, a.ID, "done")
	setStatus(t, conn, b.ID, "canceled")
	got := readyIDs(t, conn, "")
	if len(got) != 1 || got[0] != c.ID {
		t.Errorf("got %v, want [%s]", got, c.ID)
	}
}

func TestReadyBlockedByDirectBlocker(t *testing.T) {
	_, conn := connForTest(t)
	a := mkThing(t, conn, "a")
	b := mkThing(t, conn, "b")
	// b blocks a → a not ready, b still ready.
	if _, err := CreateEdge(conn, b.ID, a.ID, CreateEdgeParams{Type: "blocks"}); err != nil {
		t.Fatalf("blocks: %v", err)
	}
	got := readyIDs(t, conn, "")
	if !contains(got, b.ID) || contains(got, a.ID) {
		t.Errorf("got %v, expected b ready and a not", got)
	}

	setStatus(t, conn, b.ID, "done")
	got = readyIDs(t, conn, "")
	if !contains(got, a.ID) {
		t.Errorf("got %v, expected a ready after blocker done", got)
	}
}

func TestReadyBlockedTransitively(t *testing.T) {
	_, conn := connForTest(t)
	a := mkThing(t, conn, "a")
	b := mkThing(t, conn, "b")
	c := mkThing(t, conn, "c")
	// c blocks b, b blocks a. b is done. c is open. a should still be blocked
	// transitively via c → b → a.
	if _, err := CreateEdge(conn, c.ID, b.ID, CreateEdgeParams{Type: "blocks"}); err != nil {
		t.Fatalf("c blocks b: %v", err)
	}
	if _, err := CreateEdge(conn, b.ID, a.ID, CreateEdgeParams{Type: "blocks"}); err != nil {
		t.Fatalf("b blocks a: %v", err)
	}
	setStatus(t, conn, b.ID, "done")

	got := readyIDs(t, conn, "")
	if contains(got, a.ID) {
		t.Errorf("got %v, a should be blocked transitively by c", got)
	}
	if !contains(got, c.ID) {
		t.Errorf("got %v, c should be ready", got)
	}
}

func TestReadySubtreeOfActiveParentExcluded(t *testing.T) {
	_, conn := connForTest(t)
	parent := mkThing(t, conn, "parent")
	child := mkThing(t, conn, "child")
	grand := mkThing(t, conn, "grand")
	link(t, conn, child.ID, parent.ID, "child_of")
	link(t, conn, grand.ID, child.ID, "child_of")
	setStatus(t, conn, parent.ID, "active")

	got := readyIDs(t, conn, "")
	// parent itself is active and thus ready (it has no active ancestor).
	// child and grand have an active ancestor (parent) → excluded.
	if !contains(got, parent.ID) {
		t.Errorf("parent should be ready (active, no active ancestor); got %v", got)
	}
	if contains(got, child.ID) || contains(got, grand.ID) {
		t.Errorf("descendants of active parent should be excluded; got %v", got)
	}
}

func TestReadyActivePlanDoesNotClaimDescendants(t *testing.T) {
	_, conn := connForTest(t)
	plan := mkPlan(t, conn, "p", "")
	a := mkThing(t, conn, "a")
	link(t, conn, a.ID, plan.ID, "child_of")
	setStatus(t, conn, plan.ID, "active")

	got := readyIDs(t, conn, "")
	// Plan is type=plan so it's excluded as a candidate. But it is active,
	// so its descendants are claimed and excluded too.
	if contains(got, plan.ID) {
		t.Errorf("plan should not be a ready candidate; got %v", got)
	}
	if contains(got, a.ID) {
		t.Errorf("active plan should claim descendants; got %v", got)
	}
}

func TestReadyMutualBlockDeadlockExcludesBoth(t *testing.T) {
	// blocks cycle is rejected at edge creation, so a true mutual deadlock
	// is impossible. The next-best simulation: A blocks B, C blocks A, both
	// not-done → both unactionable until one resolves.
	_, conn := connForTest(t)
	a := mkThing(t, conn, "a")
	b := mkThing(t, conn, "b")
	c := mkThing(t, conn, "c")
	if _, err := CreateEdge(conn, a.ID, b.ID, CreateEdgeParams{Type: "blocks"}); err != nil {
		t.Fatalf("a blocks b: %v", err)
	}
	if _, err := CreateEdge(conn, c.ID, a.ID, CreateEdgeParams{Type: "blocks"}); err != nil {
		t.Fatalf("c blocks a: %v", err)
	}
	got := readyIDs(t, conn, "")
	if contains(got, a.ID) || contains(got, b.ID) {
		t.Errorf("a and b should be blocked; got %v", got)
	}
	if !contains(got, c.ID) {
		t.Errorf("c should be ready; got %v", got)
	}
}

func TestReadyScopeFilter(t *testing.T) {
	_, conn := connForTest(t)
	plan1 := mkPlan(t, conn, "p1", "")
	plan2 := mkPlan(t, conn, "p2", "")
	a := mkThing(t, conn, "a")
	b := mkThing(t, conn, "b")
	link(t, conn, a.ID, plan1.ID, "child_of")
	link(t, conn, b.ID, plan2.ID, "child_of")

	got := readyIDs(t, conn, plan1.ID)
	if len(got) != 1 || got[0] != a.ID {
		t.Errorf("scope plan1: got %v, want [%s]", got, a.ID)
	}
	got = readyIDs(t, conn, plan2.ID)
	if len(got) != 1 || got[0] != b.ID {
		t.Errorf("scope plan2: got %v, want [%s]", got, b.ID)
	}
}

func TestReadyScopeDeepDescendants(t *testing.T) {
	_, conn := connForTest(t)
	plan := mkPlan(t, conn, "p", "")
	mid := mkThing(t, conn, "mid")
	leaf := mkThing(t, conn, "leaf")
	link(t, conn, mid.ID, plan.ID, "child_of")
	link(t, conn, leaf.ID, mid.ID, "child_of")

	got := readyIDs(t, conn, plan.ID)
	// Both mid and leaf are within scope and ready.
	if !contains(got, mid.ID) || !contains(got, leaf.ID) {
		t.Errorf("got %v, want both mid and leaf", got)
	}
}

func TestReadyUnblocksCount(t *testing.T) {
	_, conn := connForTest(t)
	a := mkThing(t, conn, "a")
	b := mkThing(t, conn, "b")
	c := mkThing(t, conn, "c")
	d := mkThing(t, conn, "d")
	// a blocks b, a blocks c, a blocks d. d is done → unblocks(a) = 2.
	for _, target := range []string{b.ID, c.ID, d.ID} {
		if _, err := CreateEdge(conn, a.ID, target, CreateEdgeParams{Type: "blocks"}); err != nil {
			t.Fatalf("a blocks %s: %v", target, err)
		}
	}
	setStatus(t, conn, d.ID, "done")

	cs, err := ListReady(conn, "")
	if err != nil {
		t.Fatalf("ListReady: %v", err)
	}
	var aCount int = -1
	for _, c := range cs {
		if c.ID == a.ID {
			aCount = c.Unblocks
		}
	}
	if aCount != 2 {
		t.Errorf("unblocks(a) = %d, want 2", aCount)
	}
}

func TestReadyEmpty(t *testing.T) {
	_, conn := connForTest(t)
	a := mkThing(t, conn, "a")
	setStatus(t, conn, a.ID, "done")
	got := readyIDs(t, conn, "")
	if len(got) != 0 {
		t.Errorf("got %v, want empty", got)
	}
}

func TestReadyGroupsBySiblingsByParent(t *testing.T) {
	_, conn := connForTest(t)
	p1 := mkPlan(t, conn, "p1", "")
	p2 := mkPlan(t, conn, "p2", "")
	// Two children under each plan; verify children of one plan are
	// contiguous in the output.
	a1 := mkThing(t, conn, "a1")
	a2 := mkThing(t, conn, "a2")
	b1 := mkThing(t, conn, "b1")
	b2 := mkThing(t, conn, "b2")
	link(t, conn, a1.ID, p1.ID, "child_of")
	link(t, conn, a2.ID, p1.ID, "child_of")
	link(t, conn, b1.ID, p2.ID, "child_of")
	link(t, conn, b2.ID, p2.ID, "child_of")

	got := readyIDs(t, conn, "")
	// Expect a1,a2 contiguous and b1,b2 contiguous (parent grouping).
	if !contiguous(got, []string{a1.ID, a2.ID}) {
		t.Errorf("a1/a2 not contiguous in %v", got)
	}
	if !contiguous(got, []string{b1.ID, b2.ID}) {
		t.Errorf("b1/b2 not contiguous in %v", got)
	}
}

func TestReadyMultiParentGroupingDeterministic(t *testing.T) {
	// A thing with two parents lands in one group, deterministically: the
	// parent with the lexicographically lowest ID wins (per `primary_parent`
	// MIN(target_id)). This pins the current behavior; broader multi-parent
	// semantics are tracked separately.
	_, conn := connForTest(t)
	p1 := mkPlan(t, conn, "p1", "")
	p2 := mkPlan(t, conn, "p2", "")
	// p1's ID < p2's ID because ULIDs are monotonic and p1 was created first.
	shared := mkThing(t, conn, "shared")
	link(t, conn, shared.ID, p1.ID, "child_of")
	link(t, conn, shared.ID, p2.ID, "child_of")
	sib1 := mkThing(t, conn, "p1-sib")
	sib2 := mkThing(t, conn, "p2-sib")
	link(t, conn, sib1.ID, p1.ID, "child_of")
	link(t, conn, sib2.ID, p2.ID, "child_of")

	got := readyIDs(t, conn, "")
	// shared groups with p1's sibling, not p2's.
	if !contiguous(got, []string{shared.ID, sib1.ID}) && !contiguous(got, []string{sib1.ID, shared.ID}) {
		t.Errorf("shared should group with p1-sib (lowest parent ID); got %v", got)
	}
}

func TestReadyDeepTransitiveBlockerChain(t *testing.T) {
	_, conn := connForTest(t)
	// Chain of length 4: d blocks c blocks b blocks a. d is open, all others
	// open. a, b, c are all transitively blocked.
	a := mkThing(t, conn, "a")
	b := mkThing(t, conn, "b")
	c := mkThing(t, conn, "c")
	d := mkThing(t, conn, "d")
	if _, err := CreateEdge(conn, d.ID, c.ID, CreateEdgeParams{Type: "blocks"}); err != nil {
		t.Fatalf("d blocks c: %v", err)
	}
	if _, err := CreateEdge(conn, c.ID, b.ID, CreateEdgeParams{Type: "blocks"}); err != nil {
		t.Fatalf("c blocks b: %v", err)
	}
	if _, err := CreateEdge(conn, b.ID, a.ID, CreateEdgeParams{Type: "blocks"}); err != nil {
		t.Fatalf("b blocks a: %v", err)
	}

	got := readyIDs(t, conn, "")
	if !contains(got, d.ID) {
		t.Errorf("d (chain root) should be ready; got %v", got)
	}
	for _, id := range []string{a.ID, b.ID, c.ID} {
		if contains(got, id) {
			t.Errorf("%s is transitively blocked and should be excluded; got %v", id, got)
		}
	}

	// Finishing d unblocks the whole chain, but only c becomes immediately
	// ready (b is still blocked by c, a by b).
	setStatus(t, conn, d.ID, "done")
	got = readyIDs(t, conn, "")
	if !contains(got, c.ID) {
		t.Errorf("c should be ready after d done; got %v", got)
	}
	if contains(got, a.ID) || contains(got, b.ID) {
		t.Errorf("a and b still blocked transitively; got %v", got)
	}
}

func TestReadyScopeExcludesRoot(t *testing.T) {
	_, conn := connForTest(t)
	// The scope ID itself is not a candidate — `--scope` means "descendants
	// of this thing." Use a non-plan root to make this unambiguous.
	root := mkThing(t, conn, "root")
	child := mkThing(t, conn, "child")
	link(t, conn, child.ID, root.ID, "child_of")

	got := readyIDs(t, conn, root.ID)
	if contains(got, root.ID) {
		t.Errorf("scope root should be excluded; got %v", got)
	}
	if !contains(got, child.ID) {
		t.Errorf("child should be ready under scope; got %v", got)
	}
}

func contains(xs []string, x string) bool {
	for _, v := range xs {
		if v == x {
			return true
		}
	}
	return false
}

func equal(a, b []string) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if a[i] != b[i] {
			return false
		}
	}
	return true
}

func contiguous(xs, sub []string) bool {
	if len(sub) == 0 {
		return true
	}
	for i := 0; i+len(sub) <= len(xs); i++ {
		match := true
		for j := range sub {
			if xs[i+j] != sub[j] {
				match = false
				break
			}
		}
		if match {
			return true
		}
	}
	return false
}
