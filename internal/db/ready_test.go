package db

import (
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"zombiezen.com/go/sqlite"
)

func setStatus(t *testing.T, conn *sqlite.Conn, id string, status Status) {
	t.Helper()
	p := UpdateParams{Status: &status}
	if isTerminalStatus(status) {
		p.Message = "test fixture: " + string(status)
	}
	_, err := UpdateThing(conn, id, p)
	require.NoError(t, err, "set status %s on %s", status, id)
}

func readyIDs(t *testing.T, conn *sqlite.Conn, scopeID string) []string {
	t.Helper()
	cs, err := ListReady(conn, ListReadyParams{ScopeID: scopeID})
	require.NoError(t, err, "ListReady")
	out := make([]string, len(cs))
	for i, c := range cs {
		out[i] = c.ID
	}
	return out
}

func TestReadyOrderWithinParent(t *testing.T) {
	// Siblings under one parent, same priority, surface in created_at order, then
	// id. They're created in the same millisecond here, so the entropy-first id
	// breaks the tie arbitrarily-but-deterministically — expect (created_at, id)
	// order, not insertion order.
	_, conn := connForTest(t)
	plan := mkPlan(t, conn, "p", "")
	a := mkThing(t, conn, "a")
	b := mkThing(t, conn, "b")
	c := mkThing(t, conn, "c")
	link(t, conn, a.ID, plan.ID, "child_of")
	link(t, conn, b.ID, plan.ID, "child_of")
	link(t, conn, c.ID, plan.ID, "child_of")

	got := readyIDs(t, conn, plan.ID)
	assert.Equal(t, orderedIDs(a, b, c), got)
}

func TestReadyPlanWithOpenChildSurfacesChild(t *testing.T) {
	// Under the frontier model, a plan with an open child is NOT pickable (its
	// decomposition is unfinished); the ready child surfaces instead of the plan.
	_, conn := connForTest(t)
	plan := mkPlan(t, conn, "p", "plan body")
	a := mkThing(t, conn, "a")
	link(t, conn, a.ID, plan.ID, "child_of")

	got := readyIDs(t, conn, "")
	assert.Contains(t, got, a.ID, "expected child-only, got %v (a=%s plan=%s)", got, a.ID, plan.ID)
	assert.NotContains(t, got, plan.ID, "expected child-only, got %v (a=%s plan=%s)", got, a.ID, plan.ID)
}

func TestReadyPlanSurfacesOnceChildLands(t *testing.T) {
	// The plan joins the frontier only after its child lands: with no open
	// child it is itself pickable.
	_, conn := connForTest(t)
	plan := mkPlan(t, conn, "p", "plan body")
	a := mkThing(t, conn, "a")
	link(t, conn, a.ID, plan.ID, "child_of")
	setStatus(t, conn, a.ID, "done")

	got := readyIDs(t, conn, "")
	assert.Contains(t, got, plan.ID, "expected plan-only after child landed, got %v (a=%s plan=%s)", got, a.ID, plan.ID)
	assert.NotContains(t, got, a.ID, "expected plan-only after child landed, got %v (a=%s plan=%s)", got, a.ID, plan.ID)
}

func TestReadyPlanWithNoReadyDescendantsDoesNotAppear(t *testing.T) {
	// A plan that is itself non-actionable (observed — no outcome) and has no
	// actionable descendant has no business in ready.
	_, conn := connForTest(t)
	plan, err := CreateThing(conn, CreateParams{Type: ThingTypeWork, Subtype: "plan", Title: "p", Body: "body"})
	require.NoError(t, err, "create observed plan")
	a := mkThing(t, conn, "a")
	link(t, conn, a.ID, plan.ID, "child_of")
	setStatus(t, conn, a.ID, "done")

	got := readyIDs(t, conn, "")
	assert.NotContains(t, got, plan.ID, "expected no candidates, got %v", got)
	assert.NotContains(t, got, a.ID, "expected no candidates, got %v", got)
}

// active is in-flight, not pickable — it is out of actionableStatuses, so the
// ready CTE excludes it (mirrors deriveEffectiveStatus, which gives it
// effective_status `active`). A paused active thing is found via list, not ready.
func TestReadyExcludesActive(t *testing.T) {
	_, conn := connForTest(t)
	a := mkThing(t, conn, "a")
	setStatus(t, conn, a.ID, "active")
	got := readyIDs(t, conn, "")
	assert.NotContains(t, got, a.ID, "active is in-flight, not pickable; got %v", got)
}

func TestReadyExcludesDoneAndCanceled(t *testing.T) {
	_, conn := connForTest(t)
	a := mkThing(t, conn, "a")
	b := mkThing(t, conn, "b")
	c := mkThing(t, conn, "c")
	setStatus(t, conn, a.ID, "done")
	setStatus(t, conn, b.ID, "canceled")
	got := readyIDs(t, conn, "")
	require.Len(t, got, 1, "got %v, want [%s]", got, c.ID)
	assert.Equal(t, c.ID, got[0], "got %v, want [%s]", got, c.ID)
}

func TestReadyBlockedByDirectBlocker(t *testing.T) {
	_, conn := connForTest(t)
	a := mkThing(t, conn, "a")
	b := mkThing(t, conn, "b")
	// b blocks a → a not ready, b still ready.
	_, err := CreateEdge(conn, b.ID, a.ID, CreateEdgeParams{Type: "blocks"})
	require.NoError(t, err, "blocks")
	got := readyIDs(t, conn, "")
	assert.Contains(t, got, b.ID, "got %v, expected b ready and a not", got)
	assert.NotContains(t, got, a.ID, "got %v, expected b ready and a not", got)

	setStatus(t, conn, b.ID, "done")
	got = readyIDs(t, conn, "")
	assert.Contains(t, got, a.ID, "got %v, expected a ready after blocker done", got)
}

func TestReadyBlockedTransitively(t *testing.T) {
	_, conn := connForTest(t)
	a := mkThing(t, conn, "a")
	b := mkThing(t, conn, "b")
	c := mkThing(t, conn, "c")
	// c blocks b, b blocks a. b is done. c is open. a should still be blocked
	// transitively via c → b → a.
	_, err := CreateEdge(conn, c.ID, b.ID, CreateEdgeParams{Type: "blocks"})
	require.NoError(t, err, "c blocks b")
	_, err = CreateEdge(conn, b.ID, a.ID, CreateEdgeParams{Type: "blocks"})
	require.NoError(t, err, "b blocks a")
	setStatus(t, conn, b.ID, "done")

	got := readyIDs(t, conn, "")
	assert.NotContains(t, got, a.ID, "got %v, a should be blocked transitively by c", got)
	assert.Contains(t, got, c.ID, "got %v, c should be ready", got)
}

func TestReadyFrontierIsDeepestActionableLeaf(t *testing.T) {
	// In a three-level all-actionable chain, only the leaf is pickable: parent
	// and child each have an open child, so both are gated out. The frontier is
	// the deepest actionable thing.
	_, conn := connForTest(t)
	parent := mkThing(t, conn, "parent")
	child := mkThing(t, conn, "child")
	grand := mkThing(t, conn, "grand")
	link(t, conn, child.ID, parent.ID, "child_of")
	link(t, conn, grand.ID, child.ID, "child_of")
	setStatus(t, conn, parent.ID, "active")

	got := readyIDs(t, conn, "")
	assert.Contains(t, got, grand.ID, "the leaf grand should be the frontier; got %v", got)
	assert.NotContains(t, got, parent.ID, "ancestors with open children should be excluded; got %v", got)
	assert.NotContains(t, got, child.ID, "ancestors with open children should be excluded; got %v", got)
}

func TestReadyActivePlanWithOpenChildExcluded(t *testing.T) {
	// An active plan with a ready child is still gated by the open child; the
	// child surfaces, not the plan.
	_, conn := connForTest(t)
	plan := mkPlan(t, conn, "p", "plan body")
	a := mkThing(t, conn, "a")
	link(t, conn, a.ID, plan.ID, "child_of")
	setStatus(t, conn, plan.ID, "active")

	got := readyIDs(t, conn, "")
	assert.Contains(t, got, a.ID, "ready child should surface; got %v", got)
	assert.NotContains(t, got, plan.ID, "plan with an open child should be excluded; got %v", got)
}

func TestReadyMutualBlockDeadlockExcludesBoth(t *testing.T) {
	// blocks cycle is rejected at edge creation, so a true mutual deadlock
	// is impossible. The next-best simulation: A blocks B, C blocks A, both
	// not-done → both unactionable until one resolves.
	_, conn := connForTest(t)
	a := mkThing(t, conn, "a")
	b := mkThing(t, conn, "b")
	c := mkThing(t, conn, "c")
	_, err := CreateEdge(conn, a.ID, b.ID, CreateEdgeParams{Type: "blocks"})
	require.NoError(t, err, "a blocks b")
	_, err = CreateEdge(conn, c.ID, a.ID, CreateEdgeParams{Type: "blocks"})
	require.NoError(t, err, "c blocks a")
	got := readyIDs(t, conn, "")
	assert.NotContains(t, got, a.ID, "a and b should be blocked; got %v", got)
	assert.NotContains(t, got, b.ID, "a and b should be blocked; got %v", got)
	assert.Contains(t, got, c.ID, "c should be ready; got %v", got)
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
	require.Len(t, got, 1, "scope plan1: got %v, want [%s]", got, a.ID)
	assert.Equal(t, a.ID, got[0], "scope plan1: got %v, want [%s]", got, a.ID)
	got = readyIDs(t, conn, plan2.ID)
	require.Len(t, got, 1, "scope plan2: got %v, want [%s]", got, b.ID)
	assert.Equal(t, b.ID, got[0], "scope plan2: got %v, want [%s]", got, b.ID)
}

func TestReadyScopeDeepDescendants(t *testing.T) {
	_, conn := connForTest(t)
	plan := mkPlan(t, conn, "p", "")
	mid := mkThing(t, conn, "mid")
	leaf := mkThing(t, conn, "leaf")
	link(t, conn, mid.ID, plan.ID, "child_of")
	link(t, conn, leaf.ID, mid.ID, "child_of")

	got := readyIDs(t, conn, plan.ID)
	// Under the frontier model: mid has an open child (leaf), so leaf is the
	// pickable thing in scope; mid is gated out.
	assert.Contains(t, got, leaf.ID, "got %v, want leaf (the actionable frontier in scope)", got)
	assert.NotContains(t, got, mid.ID, "got %v, mid has an open child and should be excluded", got)
}

func TestReadyUnblocksCount(t *testing.T) {
	_, conn := connForTest(t)
	a := mkThing(t, conn, "a")
	b := mkThing(t, conn, "b")
	c := mkThing(t, conn, "c")
	d := mkThing(t, conn, "d")
	// a blocks b, a blocks c, a blocks d. d is done → unblocks(a) = 2.
	for _, target := range []string{b.ID, c.ID, d.ID} {
		_, err := CreateEdge(conn, a.ID, target, CreateEdgeParams{Type: "blocks"})
		require.NoError(t, err, "a blocks %s", target)
	}
	setStatus(t, conn, d.ID, "done")

	cs, err := ListReady(conn, ListReadyParams{})
	require.NoError(t, err, "ListReady")
	var aCount int = -1
	for _, c := range cs {
		if c.ID == a.ID {
			aCount = c.Unblocks
		}
	}
	assert.Equal(t, 2, aCount, "unblocks(a)")
}

func TestReadyEmpty(t *testing.T) {
	_, conn := connForTest(t)
	a := mkThing(t, conn, "a")
	setStatus(t, conn, a.ID, "done")
	got := readyIDs(t, conn, "")
	assert.Empty(t, got, "got %v, want empty", got)
}

func TestReadyGroupsBySiblingsByParent(t *testing.T) {
	// Scoped to a plan: the four task children become roots within scope.
	// Verify children of one parent stay contiguous in the output.
	_, conn := connForTest(t)
	plan := mkPlan(t, conn, "plan", "plan body")
	// Two intermediate parents under the plan, each with two children.
	// The intermediate parents have non-empty bodies so they themselves
	// would be candidates, but with both of their children also candidates
	// they collapse out — leaving the children as roots within scope...
	// except their parent is in scope too. To keep children as roots, link
	// them directly to the plan (single layer).
	a1 := mkThing(t, conn, "a1")
	a2 := mkThing(t, conn, "a2")
	b1 := mkThing(t, conn, "b1")
	b2 := mkThing(t, conn, "b2")
	// Create two intermediate group-parents that are *not* candidates
	// (status=done means they don't appear and don't claim descendants).
	g1 := mkThing(t, conn, "g1")
	g2 := mkThing(t, conn, "g2")
	link(t, conn, g1.ID, plan.ID, "child_of")
	link(t, conn, g2.ID, plan.ID, "child_of")
	link(t, conn, a1.ID, g1.ID, "child_of")
	link(t, conn, a2.ID, g1.ID, "child_of")
	link(t, conn, b1.ID, g2.ID, "child_of")
	link(t, conn, b2.ID, g2.ID, "child_of")
	setStatus(t, conn, g1.ID, "done")
	setStatus(t, conn, g2.ID, "done")

	got := readyIDs(t, conn, plan.ID)
	// Expect a1,a2 contiguous (grouped under g1) and b1,b2 contiguous.
	// done parents drop out as candidates so the four leaves are the
	// scoped roots; primary_parent still groups them. Entropy-first ids order
	// same-ms siblings within a group arbitrarily, so check adjacency in either
	// order.
	assert.True(t, adjacent(got, a1.ID, a2.ID), "a1/a2 not adjacent in %v", got)
	assert.True(t, adjacent(got, b1.ID, b2.ID), "b1/b2 not adjacent in %v", got)
}

func TestReadyMultiParentGroupingDeterministic(t *testing.T) {
	// A thing with two parents lands in one group, deterministically: the
	// parent with the lexicographically lowest ID wins (per `primary_parent`
	// MIN(target_id)). Parents are done so they don't claim descendants.
	_, conn := connForTest(t)
	p1 := mkThing(t, conn, "p1")
	p2 := mkThing(t, conn, "p2")
	shared := mkThing(t, conn, "shared")
	link(t, conn, shared.ID, p1.ID, "child_of")
	link(t, conn, shared.ID, p2.ID, "child_of")
	sib1 := mkThing(t, conn, "p1-sib")
	sib2 := mkThing(t, conn, "p2-sib")
	link(t, conn, sib1.ID, p1.ID, "child_of")
	link(t, conn, sib2.ID, p2.ID, "child_of")
	setStatus(t, conn, p1.ID, "done")
	setStatus(t, conn, p2.ID, "done")

	// Compute the expected grouping rather than relying on creation order.
	winningParent, winningSib := p1.ID, sib1.ID
	if p2.ID < p1.ID {
		winningParent, winningSib = p2.ID, sib2.ID
	}
	_ = winningParent

	got := readyIDs(t, conn, "")
	assert.True(t, contiguous(got, []string{shared.ID, winningSib}) || contiguous(got, []string{winningSib, shared.ID}),
		"shared should group with the sib whose parent has the lowest ID; got %v", got)
}

func TestReadyDeepTransitiveBlockerChain(t *testing.T) {
	_, conn := connForTest(t)
	// Chain of length 4: d blocks c blocks b blocks a. d is open, all others
	// open. a, b, c are all transitively blocked.
	a := mkThing(t, conn, "a")
	b := mkThing(t, conn, "b")
	c := mkThing(t, conn, "c")
	d := mkThing(t, conn, "d")
	_, err := CreateEdge(conn, d.ID, c.ID, CreateEdgeParams{Type: "blocks"})
	require.NoError(t, err, "d blocks c")
	_, err = CreateEdge(conn, c.ID, b.ID, CreateEdgeParams{Type: "blocks"})
	require.NoError(t, err, "c blocks b")
	_, err = CreateEdge(conn, b.ID, a.ID, CreateEdgeParams{Type: "blocks"})
	require.NoError(t, err, "b blocks a")

	got := readyIDs(t, conn, "")
	assert.Contains(t, got, d.ID, "d (chain root) should be ready; got %v", got)
	for _, id := range []string{a.ID, b.ID, c.ID} {
		assert.NotContains(t, got, id, "%s is transitively blocked and should be excluded; got %v", id, got)
	}

	// Finishing d unblocks the whole chain, but only c becomes immediately
	// ready (b is still blocked by c, a by b).
	setStatus(t, conn, d.ID, "done")
	got = readyIDs(t, conn, "")
	assert.Contains(t, got, c.ID, "c should be ready after d done; got %v", got)
	assert.NotContains(t, got, a.ID, "a and b still blocked transitively; got %v", got)
	assert.NotContains(t, got, b.ID, "a and b still blocked transitively; got %v", got)
}

func TestReadyScopeExcludesRoot(t *testing.T) {
	_, conn := connForTest(t)
	// The scope ID itself is not a candidate — `--scope` means "descendants
	// of this thing." Use a non-plan root to make this unambiguous.
	root := mkThing(t, conn, "root")
	child := mkThing(t, conn, "child")
	link(t, conn, child.ID, root.ID, "child_of")

	got := readyIDs(t, conn, root.ID)
	assert.NotContains(t, got, root.ID, "scope root should be excluded; got %v", got)
	assert.Contains(t, got, child.ID, "child should be ready under scope; got %v", got)
}

func TestReadyCommentExcluded(t *testing.T) {
	// A comment is not a things row, so it can never appear in ready output and
	// never counts as an open child gating its home.
	_, conn := connForTest(t)
	plan := mkPlan(t, conn, "p", "plan body")
	decision, err := CreateComment(conn, CreateCommentParams{Title: "Decision: picked X", Body: "we picked X"}, []string{plan.ID})
	require.NoError(t, err)
	a := mkThing(t, conn, "a")
	link(t, conn, a.ID, plan.ID, "child_of")

	got := readyIDs(t, conn, "")
	assert.NotContains(t, got, decision.ID, "comment must not appear; got %v", got)
	// The plan has an open child (a) so it is gated out; the ready task a is the
	// frontier. The comment homed on the plan is not a child at all.
	assert.Contains(t, got, a.ID, "ready task should be the frontier; got %v", got)
	assert.NotContains(t, got, plan.ID, "plan with an open child should be excluded; got %v", got)
}

func TestReadyOpenQuestionIncluded(t *testing.T) {
	// A question is real unresolved work (outcome "answer recorded"). Once
	// planned it appears in ready output.
	_, conn := connForTest(t)
	q, err := CreateThing(conn, CreateParams{
		Type:    ThingTypeWork,
		Subtype: "question",
		Title:   "what about Y?",
		Body:    "open question awaiting answer",
		Status:  "planned",
		Outcome: "answer recorded",
	})
	require.NoError(t, err, "create question")

	got := readyIDs(t, conn, "")
	assert.Contains(t, got, q.ID, "planned question should appear; got %v", got)
}

func TestReadyDoneParentDoesNotCollapseLiveChild(t *testing.T) {
	// A done parent must not hide a still-actionable child: the child
	// becomes the root because the parent is no longer a candidate.
	_, conn := connForTest(t)
	parent := mkThing(t, conn, "parent")
	child := mkThing(t, conn, "child")
	link(t, conn, child.ID, parent.ID, "child_of")
	setStatus(t, conn, parent.ID, "done")

	got := readyIDs(t, conn, "")
	assert.Contains(t, got, child.ID, "child should be ready; got %v", got)
	assert.NotContains(t, got, parent.ID, "done parent must not appear; got %v", got)
}

func TestReadyObservedPlanSurfacesViaChild(t *testing.T) {
	// An observed plan (no outcome, not actionable) is not itself a candidate,
	// but its ready child still surfaces — as the child, since the observed
	// parent doesn't collapse it. Replaces the retired "unscoped plan" case:
	// body-emptiness no longer drives a derived state; status does.
	_, conn := connForTest(t)
	plan, err := CreateThing(conn, CreateParams{Type: ThingTypeWork, Subtype: "plan", Title: "p", Body: "body"})
	require.NoError(t, err, "create observed plan")
	a := mkThing(t, conn, "a")
	link(t, conn, a.ID, plan.ID, "child_of")

	cs, err := ListReady(conn, ListReadyParams{})
	require.NoError(t, err, "ListReady")
	require.Len(t, cs, 1, "got %v, want the child only (observed plan is not a candidate)", cs)
	require.Equal(t, a.ID, cs[0].ID, "got %v, want the child only (observed plan is not a candidate)", cs)
	assert.Equal(t, EffectiveStatusReady, cs[0].EffectiveStatus, "ready child should report eff=ready")
}

func TestReadyEffectiveStatusOpenChildPlanIsBlocked(t *testing.T) {
	// A plan with a ready child is itself blocked by the open child (not
	// pickable); the ready frontier is the child. The plan's own effective_status
	// reports blocked.
	_, conn := connForTest(t)
	plan := mkPlan(t, conn, "p", "plan body")
	a := mkThing(t, conn, "a")
	link(t, conn, a.ID, plan.ID, "child_of")

	cs, err := ListReady(conn, ListReadyParams{})
	require.NoError(t, err)
	require.Len(t, cs, 1)
	assert.Equal(t, a.ID, cs[0].ID, "the child is the frontier, not the plan")
	assert.Equal(t, EffectiveStatusReady, cs[0].EffectiveStatus)

	got, err := GetThing(conn, plan.ID)
	require.NoError(t, err)
	assert.Equal(t, EffectiveStatusBlocked, got.EffectiveStatus, "plan with an open child is blocked")
}

func TestReadyObservedAloneDoesNotAppear(t *testing.T) {
	// An observed task (no outcome) with no children has neither own-readiness
	// nor descendant-readiness, so it must not appear.
	_, conn := connForTest(t)
	stub, err := CreateThing(conn, CreateParams{Type: ThingTypeWork, Title: "stub"})
	require.NoError(t, err, "CreateThing")
	got := readyIDs(t, conn, "")
	assert.NotContains(t, got, stub.ID, "observed stub must not be ready; got %v", got)
}

// adjacent reports whether x and y sit next to each other in xs, in either
// order. Used where two siblings must group together but their intra-group
// order is an arbitrary (id) tiebreak.
func adjacent(xs []string, x, y string) bool {
	return contiguous(xs, []string{x, y}) || contiguous(xs, []string{y, x})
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
