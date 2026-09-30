package db

import (
	"encoding/json"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"zombiezen.com/go/sqlite"
)

// setStatus is a plumbing helper for tests that exercise ready/frontier
// derivation, not the done-requires-an-achieved-goal gate itself — so when the
// target status is done, it first stamps every live goal achieved (mkThing's
// default fixture leaves a goal merely approved), the same shortcut a caller
// walking a real leaf to done would take by stamping its goals first.
func setStatus(t *testing.T, conn *sqlite.Conn, id string, status Status) {
	t.Helper()
	if status == StatusDone {
		thing, err := GetThing(conn, id)
		require.NoError(t, err, "GetThing(%s) before marking done", id)
		for _, g := range thing.Goals {
			if g.State == string(VerdictAchieved) {
				continue
			}
			_, err := CreateStamp(conn, g.ID, CreateStampParams{Verdict: VerdictAchieved})
			require.NoError(t, err, "stamp goal %s achieved on %s", g.ID, id)
		}
	}
	p := UpdateParams{Status: &status}
	if isTerminalStatus(status) {
		p.Message = "test fixture: " + string(status)
	}
	_, _, err := UpdateThing(conn, id, p)
	require.NoError(t, err, "set status %s on %s", status, id)
}

// readyIDs returns the ids of the ready frontier. With no targets it is the
// global all-work frontier; with one or more it is the actionable frontier of
// their combined completion closure.
func readyIDs(t *testing.T, conn *sqlite.Conn, targets ...string) []string {
	t.Helper()
	cs, err := ListReady(conn, ListReadyParams{Targets: targets})
	require.NoError(t, err, "ListReady")
	out := make([]string, len(cs))
	for i, c := range cs {
		out[i] = c.ID
	}
	return out
}

func TestReadyIncludeClaimed(t *testing.T) {
	_, conn := connForTest(t)
	plan := mkPlan(t, conn, "plan", "")
	claimed := mkThing(t, conn, "claimed")
	unclaimed := mkThing(t, conn, "unclaimed")
	blocked := mkThing(t, conn, "blocked")
	for _, child := range []Thing{claimed, unclaimed, blocked} {
		link(t, conn, child.ID, plan.ID, EdgeTypeChildOf)
	}
	link(t, conn, unclaimed.ID, blocked.ID, EdgeTypeBlocks)
	claim, err := setClaimAs(conn, claimed.ID, "executor-session")
	require.NoError(t, err)
	_, err = setClaimAs(conn, blocked.ID, "executor-session")
	require.NoError(t, err)
	_, err = setClaimAs(conn, plan.ID, "executor-session")
	require.NoError(t, err)

	for _, targets := range [][]string{nil, {plan.ID}} {
		plain, err := ListReady(conn, ListReadyParams{Targets: targets})
		require.NoError(t, err)
		require.Len(t, plain, 1)
		assert.Equal(t, unclaimed.ID, plain[0].ID)
		assert.False(t, plain[0].Claimed)
		assert.Nil(t, plain[0].Session)
		assert.Empty(t, plain[0].ClaimedAt)

		withClaims, err := ListReady(conn, ListReadyParams{Targets: targets, IncludeClaimed: true})
		require.NoError(t, err)
		require.Len(t, withClaims, 2)
		assert.Equal(t, claimed.ID, withClaims[0].ID)
		assert.Equal(t, FrontierReady, withClaims[0].Frontier)
		assert.True(t, withClaims[0].Claimed)
		require.NotNil(t, withClaims[0].Session)
		assert.Equal(t, claim.Session, *withClaims[0].Session)
		assert.Equal(t, claim.ClaimedAt, withClaims[0].ClaimedAt)
		assert.Equal(t, unclaimed.ID, withClaims[1].ID)
		assert.Nil(t, withClaims[1].Session)
		assert.Empty(t, withClaims[1].ClaimedAt)
	}
}

func TestReadyIncludeClaimedOmitsReviewableAndPreservesEmptySession(t *testing.T) {
	_, conn := connForTest(t)
	reviewable := mkPlan(t, conn, "reviewable", "")
	reviewable = stampFirstGoalAchieved(t, conn, reviewable)
	_, err := setClaimAs(conn, reviewable.ID, "executor-session")
	require.NoError(t, err)
	ready := mkThing(t, conn, "ready")
	claim, err := setClaimAs(conn, ready.ID, "")
	require.NoError(t, err)

	got, err := ListReady(conn, ListReadyParams{IncludeClaimed: true})
	require.NoError(t, err)
	require.Len(t, got, 1)
	assert.Equal(t, ready.ID, got[0].ID)
	require.NotNil(t, got[0].Session)
	assert.Empty(t, *got[0].Session)
	assert.Equal(t, claim.ClaimedAt, got[0].ClaimedAt)
	encoded, err := json.Marshal(got[0])
	require.NoError(t, err)
	assert.Contains(t, string(encoded), `"session":""`)
}

func TestReadyOrderWithinParent(t *testing.T) {
	// Siblings under one parent surface in created_at order, then id.
	_, conn := connForTest(t)
	plan := mkPlan(t, conn, "p", "")
	a := mkThing(t, conn, "a")
	b := mkThing(t, conn, "b")
	c := mkThing(t, conn, "c")
	link(t, conn, a.ID, plan.ID, "child_of")
	link(t, conn, b.ID, plan.ID, "child_of")
	link(t, conn, c.ID, plan.ID, "child_of")
	require.NoError(t, Exec(conn,
		"UPDATE things SET created_at = CASE id WHEN ? THEN 300 WHEN ? THEN 100 WHEN ? THEN 200 END WHERE id IN (?, ?, ?)",
		a.ID, b.ID, c.ID, a.ID, b.ID, c.ID,
	))

	got := readyIDs(t, conn, plan.ID)
	assert.Equal(t, []string{b.ID, c.ID, a.ID}, got)
}

func TestReadyPlanWithOpenChildSurfacesChild(t *testing.T) {
	// Under the frontier model, a plan with an open child is NOT pickable (its
	// decomposition is unfinished); the ready child surfaces instead of the plan.
	_, conn := connForTest(t)
	plan := mkPlan(t, conn, "p", "plan body")
	a := mkThing(t, conn, "a")
	link(t, conn, a.ID, plan.ID, "child_of")

	got := readyIDs(t, conn)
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

	got := readyIDs(t, conn)
	assert.Contains(t, got, plan.ID, "expected plan-only after child landed, got %v (a=%s plan=%s)", got, a.ID, plan.ID)
	assert.NotContains(t, got, a.ID, "expected plan-only after child landed, got %v (a=%s plan=%s)", got, a.ID, plan.ID)
}

func TestReadyPlanWithNoReadyDescendantsDoesNotAppear(t *testing.T) {
	// A plan that is itself non-actionable (open — no outcome) and has no
	// actionable descendant has no business in ready.
	_, conn := connForTest(t)
	plan, err := CreateThing(conn, CreateParams{Subtype: "plan", Title: "p", Body: NewProseLiteral("body")})
	require.NoError(t, err, "create open plan")
	a := mkThing(t, conn, "a")
	link(t, conn, a.ID, plan.ID, "child_of")
	setStatus(t, conn, a.ID, "done")

	got := readyIDs(t, conn)
	assert.NotContains(t, got, plan.ID, "expected no candidates, got %v", got)
	assert.NotContains(t, got, a.ID, "expected no candidates, got %v", got)
}

func TestReadyExcludesDoneAndCanceled(t *testing.T) {
	_, conn := connForTest(t)
	a := mkThing(t, conn, "a")
	b := mkThing(t, conn, "b")
	c := mkThing(t, conn, "c")
	setStatus(t, conn, a.ID, "done")
	setStatus(t, conn, b.ID, "canceled")
	got := readyIDs(t, conn)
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
	got := readyIDs(t, conn)
	assert.Contains(t, got, b.ID, "got %v, expected b ready and a not", got)
	assert.NotContains(t, got, a.ID, "got %v, expected b ready and a not", got)

	setStatus(t, conn, b.ID, "done")
	got = readyIDs(t, conn)
	assert.Contains(t, got, a.ID, "got %v, expected a ready after blocker done", got)
}

func TestReadyAncestorBlockerGatesPlanSubtree(t *testing.T) {
	// The ticket's repro: B blocks P, P has children C1..Cn. The children have
	// no direct blocker, but they can't be finished while B is open (P can't
	// be), so the blocker gates the whole subtree (migration 037): global ready
	// omits them, `ready P` returns only B, and finishing B restores them.
	_, conn := connForTest(t)
	plan := mkPlan(t, conn, "p", "plan body")
	c1 := mkThing(t, conn, "c1")
	c2 := mkThing(t, conn, "c2")
	b := mkThing(t, conn, "b")
	link(t, conn, c1.ID, plan.ID, "child_of")
	link(t, conn, c2.ID, plan.ID, "child_of")
	link(t, conn, b.ID, plan.ID, "blocks")

	got := readyIDs(t, conn)
	assert.Contains(t, got, b.ID, "the blocker is the only actionable work; got %v", got)
	assert.NotContains(t, got, c1.ID, "children of a blocked plan must not be ready; got %v", got)
	assert.NotContains(t, got, c2.ID, "children of a blocked plan must not be ready; got %v", got)
	assert.NotContains(t, got, plan.ID, "the blocked plan itself is not ready; got %v", got)

	got = readyIDs(t, conn, plan.ID)
	assert.Equal(t, []string{b.ID}, got, "ready P must return only the blocker")

	setStatus(t, conn, b.ID, "done")
	got = readyIDs(t, conn)
	assert.Contains(t, got, c1.ID, "children return once the blocker lands; got %v", got)
	assert.Contains(t, got, c2.ID, "children return once the blocker lands; got %v", got)
}

func TestReadyAncestorBlockerGatesThroughDoneIntermediate(t *testing.T) {
	// Depth, and descent through a terminal intermediate: B blocks P, mid is a
	// DONE child of P, grand is mid's open child. grand is still inside P's
	// subtree — the gate descends through the done container the same way the
	// targeted closure does — so grand is not ready until B lands.
	_, conn := connForTest(t)
	plan := mkPlan(t, conn, "p", "plan body")
	mid := mkThing(t, conn, "mid")
	grand := mkThing(t, conn, "grand")
	b := mkThing(t, conn, "b")
	// Land mid before filing grand under it — the done gate rejects closing a
	// parent over an open child, but new work can land under a done container.
	setStatus(t, conn, mid.ID, "done")
	link(t, conn, mid.ID, plan.ID, "child_of")
	link(t, conn, grand.ID, mid.ID, "child_of")
	link(t, conn, b.ID, plan.ID, "blocks")

	got := readyIDs(t, conn)
	assert.NotContains(t, got, grand.ID, "a grandchild of a blocked plan must not be ready, even through a done intermediate; got %v", got)
	assert.Contains(t, got, b.ID, "the blocker is the actionable work; got %v", got)

	setStatus(t, conn, b.ID, "done")
	got = readyIDs(t, conn)
	assert.Contains(t, got, grand.ID, "grandchild returns once the blocker lands; got %v", got)
}

func TestReadyAncestorBlockerMultiParentGatesShared(t *testing.T) {
	// Multi-parent: c is a child of BOTH a blocked plan and a clean plan. The
	// blocked plan's subtree is gated in full, and c is in it, so c is not
	// ready — any blocked ancestor gates a child, even when another parent
	// path is clear. Deliberate: the goal is that ready never hands out a leaf
	// whose ancestor plan is blocked, and c still can't help finish the
	// blocked plan. (The multi-parent design ticket may revisit this; this
	// test pins the chosen behavior.)
	_, conn := connForTest(t)
	blocked := mkPlan(t, conn, "blocked-plan", "")
	clean := mkPlan(t, conn, "clean-plan", "")
	c := mkThing(t, conn, "c")
	b := mkThing(t, conn, "b")
	link(t, conn, c.ID, blocked.ID, "child_of")
	link(t, conn, c.ID, clean.ID, "child_of")
	link(t, conn, b.ID, blocked.ID, "blocks")

	got := readyIDs(t, conn)
	assert.NotContains(t, got, c.ID, "a child with any blocked ancestor is gated; got %v", got)

	got = readyIDs(t, conn, clean.ID)
	assert.NotContains(t, got, c.ID, "targeting the clean parent doesn't lift the gate; got %v", got)
}

func TestReadyTerminalAncestorBlockerDoesNotGate(t *testing.T) {
	// A blocker on a terminal ancestor gates nothing: the block was sequencing
	// for work that already settled. c starts as a shared child of the blocked
	// plan and a keeper plan, so canceling the blocked plan spares it (the
	// cancel cascade holds out a child with a second live parent). Once the
	// blocked plan is canceled, its open blocker b stops gating c.
	_, conn := connForTest(t)
	plan := mkPlan(t, conn, "p", "plan body")
	keeper := mkPlan(t, conn, "keeper", "")
	c := mkThing(t, conn, "c")
	b := mkThing(t, conn, "b")
	link(t, conn, c.ID, plan.ID, "child_of")
	link(t, conn, c.ID, keeper.ID, "child_of")
	link(t, conn, b.ID, plan.ID, "blocks")

	got := readyIDs(t, conn)
	assert.NotContains(t, got, c.ID, "c is gated while the blocked plan is live; got %v", got)

	setStatus(t, conn, plan.ID, "canceled")
	got = readyIDs(t, conn)
	assert.Contains(t, got, c.ID, "a canceled ancestor's blocker must not gate; got %v", got)
}

func TestReadyTransitiveDoneBlockerDoesNotGateChildren(t *testing.T) {
	// The deliberate direct-vs-transitive asymmetry (migration 037 header,
	// docs/ARCHITECTURE.md): ancestor_blockers hands down a plan's DIRECT live
	// blockers only, so a plan blocked only transitively — through a done
	// blocker node — does NOT gate its children. c blocks b, b blocks plan; b
	// is done, c is open. The plan is blocked transitively (ready.go's global
	// walk), but its child x stays ready because the transitive-through-done
	// blockedness does not propagate to the subtree. Pins the asymmetry so a
	// later "make ancestor_blockers transitive" change can't break it silently.
	_, conn := connForTest(t)
	plan := mkPlan(t, conn, "p", "plan body")
	x := mkThing(t, conn, "x")
	b := mkThing(t, conn, "b")
	c := mkThing(t, conn, "c")
	link(t, conn, x.ID, plan.ID, "child_of")
	_, err := CreateEdge(conn, b.ID, plan.ID, CreateEdgeParams{Type: "blocks"})
	require.NoError(t, err, "b blocks plan")
	_, err = CreateEdge(conn, c.ID, b.ID, CreateEdgeParams{Type: "blocks"})
	require.NoError(t, err, "c blocks b")
	setStatus(t, conn, b.ID, "done")

	got := readyIDs(t, conn)
	assert.Contains(t, got, x.ID, "a plan blocked only transitively through a done node must not gate its child; got %v", got)
	assert.NotContains(t, got, plan.ID, "the plan is still blocked transitively via c → b; got %v", got)
	assert.Contains(t, got, c.ID, "c is the actionable blocker; got %v", got)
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

	got := readyIDs(t, conn)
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

	got := readyIDs(t, conn)
	assert.Contains(t, got, grand.ID, "the leaf grand should be the frontier; got %v", got)
	assert.NotContains(t, got, parent.ID, "ancestors with open children should be excluded; got %v", got)
	assert.NotContains(t, got, child.ID, "ancestors with open children should be excluded; got %v", got)
}

func TestReadyPlanWithOpenChildExcluded(t *testing.T) {
	// A plan with a ready child is gated by the open child; the child surfaces,
	// not the plan.
	_, conn := connForTest(t)
	plan := mkPlan(t, conn, "p", "plan body")
	a := mkThing(t, conn, "a")
	link(t, conn, a.ID, plan.ID, "child_of")

	got := readyIDs(t, conn)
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
	got := readyIDs(t, conn)
	assert.NotContains(t, got, a.ID, "a and b should be blocked; got %v", got)
	assert.NotContains(t, got, b.ID, "a and b should be blocked; got %v", got)
	assert.Contains(t, got, c.ID, "c should be ready; got %v", got)
}

func TestReadyTargetContainerFrontier(t *testing.T) {
	// A container target returns the ready child/decomposition work needed to
	// complete it (closure condition 2). Each plan's closure is independent, so
	// targeting one returns only its child.
	_, conn := connForTest(t)
	plan1 := mkPlan(t, conn, "p1", "")
	plan2 := mkPlan(t, conn, "p2", "")
	a := mkThing(t, conn, "a")
	b := mkThing(t, conn, "b")
	link(t, conn, a.ID, plan1.ID, "child_of")
	link(t, conn, b.ID, plan2.ID, "child_of")

	got := readyIDs(t, conn, plan1.ID)
	require.Len(t, got, 1, "target plan1: got %v, want [%s]", got, a.ID)
	assert.Equal(t, a.ID, got[0], "target plan1: got %v, want [%s]", got, a.ID)
	got = readyIDs(t, conn, plan2.ID)
	require.Len(t, got, 1, "target plan2: got %v, want [%s]", got, b.ID)
	assert.Equal(t, b.ID, got[0], "target plan2: got %v, want [%s]", got, b.ID)
}

func TestReadyTargetDeepDescendants(t *testing.T) {
	_, conn := connForTest(t)
	plan := mkPlan(t, conn, "p", "")
	mid := mkThing(t, conn, "mid")
	leaf := mkThing(t, conn, "leaf")
	link(t, conn, mid.ID, plan.ID, "child_of")
	link(t, conn, leaf.ID, mid.ID, "child_of")

	got := readyIDs(t, conn, plan.ID)
	// mid has an open child (leaf), so leaf is the pickable thing in the closure;
	// mid is gated out by the eligibility predicate.
	assert.Contains(t, got, leaf.ID, "got %v, want leaf (the actionable frontier)", got)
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
	got := readyIDs(t, conn)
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
	// Close the group-parents before wiring their children: the terminal guard
	// forbids marking a parent done over an open descendant, but the done-parent /
	// live-child state this test relies on still arises when children land after
	// the close.
	setStatus(t, conn, g1.ID, "done")
	setStatus(t, conn, g2.ID, "done")
	link(t, conn, a1.ID, g1.ID, "child_of")
	link(t, conn, a2.ID, g1.ID, "child_of")
	link(t, conn, b1.ID, g2.ID, "child_of")
	link(t, conn, b2.ID, g2.ID, "child_of")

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
	// Close the parents before wiring children: the terminal guard forbids marking
	// a parent done over an open descendant, but raw writes can still produce the
	// done-parent/live-child state this test pins.
	setStatus(t, conn, p1.ID, "done")
	setStatus(t, conn, p2.ID, "done")
	shared := mkThing(t, conn, "shared")
	link(t, conn, shared.ID, p1.ID, "child_of")
	link(t, conn, shared.ID, p2.ID, "child_of")
	sib1 := mkThing(t, conn, "p1-sib")
	sib2 := mkThing(t, conn, "p2-sib")
	link(t, conn, sib1.ID, p1.ID, "child_of")
	link(t, conn, sib2.ID, p2.ID, "child_of")

	// Compute the expected grouping rather than relying on creation order.
	winningParent, winningSib := p1.ID, sib1.ID
	if p2.ID < p1.ID {
		winningParent, winningSib = p2.ID, sib2.ID
	}
	_ = winningParent

	got := readyIDs(t, conn)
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

	got := readyIDs(t, conn)
	assert.Contains(t, got, d.ID, "d (chain root) should be ready; got %v", got)
	for _, id := range []string{a.ID, b.ID, c.ID} {
		assert.NotContains(t, got, id, "%s is transitively blocked and should be excluded; got %v", id, got)
	}

	// Finishing d unblocks the whole chain, but only c becomes immediately
	// ready (b is still blocked by c, a by b).
	setStatus(t, conn, d.ID, "done")
	got = readyIDs(t, conn)
	assert.Contains(t, got, c.ID, "c should be ready after d done; got %v", got)
	assert.NotContains(t, got, a.ID, "a and b still blocked transitively; got %v", got)
	assert.NotContains(t, got, b.ID, "a and b still blocked transitively; got %v", got)
}

func TestReadyTargetItselfWhenReady(t *testing.T) {
	// Condition 4 / flips the old TestReadyScopeExcludesRoot: under the closure
	// model the target is a closure member, so a target that is itself ready with
	// no open prerequisites appears as a frontier item. (The old --scope contract
	// excluded the scope root; the closure includes it.)
	_, conn := connForTest(t)
	target := mkThing(t, conn, "target")

	got := readyIDs(t, conn, target.ID)
	assert.Contains(t, got, target.ID, "a ready target with no prerequisites should appear; got %v", got)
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

	got := readyIDs(t, conn)
	assert.NotContains(t, got, decision.ID, "comment must not appear; got %v", got)
	// The plan has an open child (a) so it is gated out; the ready task a is the
	// frontier. The comment homed on the plan is not a child at all.
	assert.Contains(t, got, a.ID, "ready task should be the frontier; got %v", got)
	assert.NotContains(t, got, plan.ID, "plan with an open child should be excluded; got %v", got)
}

func TestReadyOpenQuestionIncluded(t *testing.T) {
	// A question is real unresolved work (outcome "answer recorded"). Once its
	// goal is approved it appears in ready output.
	_, conn := connForTest(t)
	q, err := CreateThing(conn, CreateParams{
		Subtype: "question",
		Title:   "what about Y?",
		Body:    NewProseLiteral("open question awaiting answer"),
		Goals:   []GoalDeclaration{{Outcome: "answer recorded", Verification: "answer recorded in a comment"}},
	})
	require.NoError(t, err, "create question")
	q = stampFirstGoalApproved(t, conn, q)

	got := readyIDs(t, conn)
	assert.Contains(t, got, q.ID, "open question should appear; got %v", got)
}

func TestReadyDoneParentDoesNotCollapseLiveChild(t *testing.T) {
	// A done parent must not hide a still-actionable child: the child
	// becomes the root because the parent is no longer a candidate.
	_, conn := connForTest(t)
	parent := mkThing(t, conn, "parent")
	child := mkThing(t, conn, "child")
	// Close the parent before linking the child: the terminal guard forbids
	// marking a parent done over an open descendant, but linking a child after
	// the close still produces the done-parent/live-child state pinned here.
	setStatus(t, conn, parent.ID, "done")
	link(t, conn, child.ID, parent.ID, "child_of")

	got := readyIDs(t, conn)
	assert.Contains(t, got, child.ID, "child should be ready; got %v", got)
	assert.NotContains(t, got, parent.ID, "done parent must not appear; got %v", got)
}

func TestReadyOpenPlanSurfacesViaChild(t *testing.T) {
	// An open plan (no outcome, not actionable) is not itself a candidate,
	// but its ready child still surfaces — as the child, since the open
	// parent doesn't collapse it. Replaces the retired "unscoped plan" case:
	// body-emptiness no longer drives a derived state; status does.
	_, conn := connForTest(t)
	plan, err := CreateThing(conn, CreateParams{Subtype: "plan", Title: "p", Body: NewProseLiteral("body")})
	require.NoError(t, err, "create open plan")
	a := mkThing(t, conn, "a")
	link(t, conn, a.ID, plan.ID, "child_of")

	cs, err := ListReady(conn, ListReadyParams{})
	require.NoError(t, err, "ListReady")
	require.Len(t, cs, 1, "got %v, want the child only (open plan is not a candidate)", cs)
	require.Equal(t, a.ID, cs[0].ID, "got %v, want the child only (open plan is not a candidate)", cs)
	assert.Equal(t, FrontierReady, cs[0].Frontier, "ready child should report frontier=ready")
}

func TestReadyFrontierOpenChildPlanIsBlocked(t *testing.T) {
	// A plan with a ready child is itself blocked by the open child (not
	// pickable); the ready frontier is the child. The plan's own frontier
	// reports blocked.
	_, conn := connForTest(t)
	plan := mkPlan(t, conn, "p", "plan body")
	a := mkThing(t, conn, "a")
	link(t, conn, a.ID, plan.ID, "child_of")

	cs, err := ListReady(conn, ListReadyParams{})
	require.NoError(t, err)
	require.Len(t, cs, 1)
	assert.Equal(t, a.ID, cs[0].ID, "the child is the frontier, not the plan")
	assert.Equal(t, FrontierReady, cs[0].Frontier)

	got, err := GetThing(conn, plan.ID)
	require.NoError(t, err)
	assert.Equal(t, FrontierBlocked, got.Frontier, "plan with an open child is blocked")
}

func TestReadyOpenAloneDoesNotAppear(t *testing.T) {
	// An open task (no outcome) with no children has neither own-readiness
	// nor descendant-readiness, so it must not appear.
	_, conn := connForTest(t)
	stub, err := CreateThing(conn, CreateParams{Title: "stub"})
	require.NoError(t, err, "CreateThing")
	got := readyIDs(t, conn)
	assert.NotContains(t, got, stub.ID, "open stub must not be ready; got %v", got)
}

// --- Completion-closure ready (plan rnh1cycbdtcd1yqq) -----------------------
//
// These exercise the multi-target completion closure: ready(targets) returns
// the actionable frontier of the targets' combined closure, walking child_of
// descendants AND transitive unfinished blocks predecessors (plus those
// predecessors' child_of decomposition), stopping at terminal nodes. They are
// red against the descendant-only stub and pass only once the closure lands.

func TestReadyClosureTargetBlockedReturnsFirstReadyBlocker(t *testing.T) {
	// Condition 1: a target leaf blocked by A, A blocked by ready B. The target
	// and A are both blocked; B is the first actionable prerequisite. The closure
	// must surface B even though it is outside the target's child subtree.
	_, conn := connForTest(t)
	target := mkThing(t, conn, "target")
	a := mkThing(t, conn, "a")
	b := mkThing(t, conn, "b")
	link(t, conn, a.ID, target.ID, "blocks") // a blocks target
	link(t, conn, b.ID, a.ID, "blocks")      // b blocks a

	got := readyIDs(t, conn, target.ID)
	assert.Contains(t, got, b.ID, "B is the first ready blocker and must be in the closure frontier; got %v", got)
	assert.NotContains(t, got, target.ID, "target is blocked; got %v", got)
	assert.NotContains(t, got, a.ID, "A is blocked by B; got %v", got)
}

func TestReadyClosureDescendantBlockedByExternalBlocker(t *testing.T) {
	// Condition 3: a target container's descendant is blocked by a ready blocker
	// that lives outside the subtree. The closure pulls in that external blocker.
	_, conn := connForTest(t)
	plan := mkPlan(t, conn, "plan", "plan body")
	leaf := mkThing(t, conn, "leaf")
	blocker := mkThing(t, conn, "blocker") // NOT under plan
	link(t, conn, leaf.ID, plan.ID, "child_of")
	link(t, conn, blocker.ID, leaf.ID, "blocks")

	got := readyIDs(t, conn, plan.ID)
	assert.Contains(t, got, blocker.ID, "external blocker of a descendant must be in the closure; got %v", got)
	assert.NotContains(t, got, leaf.ID, "leaf is blocked; got %v", got)
	assert.NotContains(t, got, plan.ID, "plan has an open child and is not pickable; got %v", got)
}

func TestReadyClosureJointFixpoint(t *testing.T) {
	// Condition 5: the alternating child_of/blocks fixpoint. The target is blocked
	// by a container blocker; that blocker has a child_of child; the child has its
	// own ready blocker. Reaching the deepest blocker requires expanding blocks,
	// then child_of, then blocks again — a single child_of-then-blocks pass would
	// miss it.
	_, conn := connForTest(t)
	target := mkThing(t, conn, "target")
	blockerPlan := mkPlan(t, conn, "blocker-plan", "blocker plan body")
	blockerChild := mkThing(t, conn, "blocker-child")
	deepBlocker := mkThing(t, conn, "deep-blocker")
	link(t, conn, blockerPlan.ID, target.ID, "blocks")         // blockerPlan blocks target
	link(t, conn, blockerChild.ID, blockerPlan.ID, "child_of") // blockerChild decomposes blockerPlan
	link(t, conn, deepBlocker.ID, blockerChild.ID, "blocks")   // deepBlocker blocks blockerChild

	got := readyIDs(t, conn, target.ID)
	assert.Contains(t, got, deepBlocker.ID, "the joint fixpoint must reach the deep blocker; got %v", got)
	assert.NotContains(t, got, target.ID, "target is blocked; got %v", got)
	assert.NotContains(t, got, blockerChild.ID, "blockerChild is blocked by deepBlocker; got %v", got)
}

func TestReadyClosureStopsAtDoneBlocker(t *testing.T) {
	// Condition 6: traversal stops at terminal nodes. A done blocker's own
	// unfinished prerequisite is NOT pulled into the closure — the done blocker no
	// longer holds the target open, so its predecessors are irrelevant.
	_, conn := connForTest(t)
	target := mkThing(t, conn, "target")
	doneBlocker := mkThing(t, conn, "done-blocker")
	upstream := mkThing(t, conn, "upstream") // would-be prerequisite behind the done blocker
	link(t, conn, doneBlocker.ID, target.ID, "blocks")
	link(t, conn, upstream.ID, doneBlocker.ID, "blocks")
	setStatus(t, conn, doneBlocker.ID, "done")

	got := readyIDs(t, conn, target.ID)
	assert.Contains(t, got, target.ID, "target is unblocked once its blocker is done; got %v", got)
	assert.NotContains(t, got, upstream.ID, "a done blocker's own prerequisite must not be pulled in; got %v", got)
}

func TestReadyClosureMultiTargetUnion(t *testing.T) {
	// Condition 7: multiple targets return the union of their closure frontiers,
	// and a dependency shared by two targets appears exactly once.
	_, conn := connForTest(t)
	t1 := mkThing(t, conn, "t1")
	t2 := mkThing(t, conn, "t2")
	shared := mkThing(t, conn, "shared") // blocks both targets
	only1 := mkThing(t, conn, "only1")   // blocks t1 only
	link(t, conn, shared.ID, t1.ID, "blocks")
	link(t, conn, shared.ID, t2.ID, "blocks")
	link(t, conn, only1.ID, t1.ID, "blocks")

	got := readyIDs(t, conn, t1.ID, t2.ID)
	assert.Contains(t, got, shared.ID, "shared blocker must appear; got %v", got)
	assert.Contains(t, got, only1.ID, "t1's own blocker must appear; got %v", got)
	// t1 and t2 are both blocked (shared is open), so neither target is a frontier
	// item yet.
	assert.NotContains(t, got, t1.ID, "t1 is blocked; got %v", got)
	assert.NotContains(t, got, t2.ID, "t2 is blocked; got %v", got)
	// The shared dependency appears once, not once per target.
	var sharedCount int
	for _, id := range got {
		if id == shared.ID {
			sharedCount++
		}
	}
	assert.Equal(t, 1, sharedCount, "shared dependency must appear exactly once; got %v", got)
}

// TestReadyExcludesReviewable covers the reviewable exclusion: a thing whose own
// goal is achieved & fresh reads frontier `reviewable`, not `ready`, in the
// things_frontier view — it's awaiting a landing decision, not work to pick up. Mirrors
// TestFrontier_ReviewableAndBulkAgree at the frontier-field level; this asserts
// the same rule through `ListReady`.
func TestReadyExcludesReviewable(t *testing.T) {
	_, conn := connForTest(t)
	thing := mkThing(t, conn, "milestone")
	assert.Contains(t, readyIDs(t, conn), thing.ID, "approved-only goal: ready")

	thing = stampFirstGoalAchieved(t, conn, thing)
	assert.NotContains(t, readyIDs(t, conn), thing.ID, "achieved goal: reviewable, not ready")
}

// Reviewable requires every own goal to be achieved. One achieved
// goal alongside an approved-only goal leaves work to pick up, so both GetThing
// and ListReady must report it as ready. This pins ALL rather than ANY in the
// view's reviewable (unachieved-goal) check.
func TestReviewableRequiresEveryGoalAchieved(t *testing.T) {
	_, conn := connForTest(t)
	thing := stampFirstGoalAchieved(t, conn, mkThing(t, conn, "multi-goal thing"))

	second, err := CreateGoal(conn, thing.ID, CreateGoalParams{
		Outcome:      "second outcome",
		Verification: "second verification",
	})
	require.NoError(t, err)
	stampSeq(t, conn, second.ID, VerdictApproved, "")

	thing, err = GetThing(conn, thing.ID)
	require.NoError(t, err)
	assert.Equal(t, FrontierReady, thing.Frontier, "an approved-only goal keeps the thing ready")
	assert.Contains(t, readyIDs(t, conn), thing.ID, "ListReady agrees with GetThing")

	stampSeq(t, conn, second.ID, VerdictAchieved, "")

	thing, err = GetThing(conn, thing.ID)
	require.NoError(t, err)
	assert.Equal(t, FrontierReviewable, thing.Frontier, "all goals achieved makes the thing reviewable")
	assert.NotContains(t, readyIDs(t, conn), thing.ID, "reviewable work is not pickable")
}

// TestReadyOpenNoteDoesNotBlock covers the note exception through
// ListReady. The note itself stays out of ready, while its approved plan
// remains pickable.
func TestReadyOpenNoteDoesNotBlock(t *testing.T) {
	_, conn := connForTest(t)
	parent := mkThing(t, conn, "parent")
	note, err := CreateThing(conn, CreateParams{Title: "raw evidence", Body: NewProseLiteral("x")})
	require.NoError(t, err)
	link(t, conn, note.ID, parent.ID, "child_of")

	assert.Contains(t, readyIDs(t, conn), parent.ID, "an open note doesn't block its parent")
	assert.NotContains(t, readyIDs(t, conn), note.ID, "a note is never actionable")
}

// adjacent reports whether x and y sit next to each other in xs, in either
// order. Used where two siblings must group together but their intra-group
// order is an arbitrary (id) tiebreak.
func adjacent(xs []string, x, y string) bool {
	return contiguous(xs, []string{x, y}) || contiguous(xs, []string{y, x})
}

// TestReadyGoalApprovalGates covers this leaf's headline condition at the Go
// level, including staleness — which has no CLI edit path yet (goals are
// append-only through `update`), so the txtar (ready_goal_approval.txtar)
// covers unapproved/rejected only and this test covers the full set,
// including stale, via a direct SQL edit to the goal's outcome.
func TestReadyGoalApprovalGates(t *testing.T) {
	_, conn := connForTest(t)
	thing, err := CreateThing(conn, CreateParams{
		Title: "leaf", Body: NewProseLiteral("x"),
		Goals: []GoalDeclaration{{Outcome: "o", Verification: "c"}},
	})
	require.NoError(t, err)
	require.Len(t, thing.Goals, 1)
	goalID := thing.Goals[0].ID

	assert.NotContains(t, readyIDs(t, conn), thing.ID, "declared, unstamped goal: not ready")

	stampSeq(t, conn, goalID, VerdictApproved, "")
	assert.Contains(t, readyIDs(t, conn), thing.ID, "approved goal: ready")

	stampSeq(t, conn, goalID, VerdictRejected, "not value-framed")
	assert.NotContains(t, readyIDs(t, conn), thing.ID, "rejected goal drops back to declared: not ready")

	stampSeq(t, conn, goalID, VerdictApproved, "")
	assert.Contains(t, readyIDs(t, conn), thing.ID, "re-approved: ready")

	_, _, err = UpdateThing(conn, thing.ID, UpdateParams{
		Goals: &[]GoalDeclaration{{ID: new(goalID), Outcome: "a materially different value"}}})
	require.NoError(t, err)
	assert.NotContains(t, readyIDs(t, conn), thing.ID, "editing the goal text stales the approval: not ready")

	stampSeq(t, conn, goalID, VerdictApproved, "")
	assert.Contains(t, readyIDs(t, conn), thing.ID, "re-approving against the revised text: ready")
}

// stampSeq lands a stamp on goalID. CreateStamp assigns its monotonic
// write_order, so adjacent fixture stamps don't need timing guards.
func stampSeq(t *testing.T, conn *sqlite.Conn, goalID string, verdict Verdict, description string) {
	t.Helper()
	_, err := CreateStamp(conn, goalID, CreateStampParams{Verdict: verdict, Description: description})
	require.NoError(t, err)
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
