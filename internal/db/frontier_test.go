package db

import (
	"sort"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"zombiezen.com/go/sqlite"
)

// mkReady creates a planned thing with an approved goal — the canonical "ready"
// shape under the status-progression model: planned with a reviewed declaration
// and no unfinished blockers.
// Also serves as a generic non-terminal blocker.
func mkReady(t *testing.T, conn *sqlite.Conn, title string) Thing {
	t.Helper()
	th, err := CreateThing(conn, CreateParams{Title: title, Body: NewProseLiteral("x"), Status: "planned", Goals: []GoalDeclaration{{Outcome: "o", Verification: "c"}}})
	require.NoError(t, err)
	return stampFirstGoalApproved(t, conn, th)
}

func TestFrontier_PlannedIsReady(t *testing.T) {
	_, conn := connForTest(t)

	thing := mkReady(t, conn, "planned task")
	got, err := GetThing(conn, thing.ID)
	require.NoError(t, err)
	assert.Equal(t, FrontierReady, got.Frontier)
}

// active is in-flight, not pickable: the things_frontier view treats only
// `planned` as actionable, so an active thing mirrors to frontier `active`
// rather than deriving `ready`.
func TestFrontier_ActiveMirrors(t *testing.T) {
	_, conn := connForTest(t)

	thing := mkReady(t, conn, "active task")
	active := Status("active")
	_, _, err := UpdateThing(conn, thing.ID, UpdateParams{Status: &active})
	require.NoError(t, err)

	got, err := GetThing(conn, thing.ID)
	require.NoError(t, err)
	assert.Equal(t, FrontierActive, got.Frontier)
}

func TestFrontier_ObservedMirrors(t *testing.T) {
	// observed is the old `unscoped` state, now stored: a captured thing with no
	// outcome. It mirrors through (not actionable), regardless of body content —
	// emptiness no longer drives a derived state.
	_, conn := connForTest(t)

	noBody, err := CreateThing(conn, CreateParams{Title: "no body"})
	require.NoError(t, err)
	withBody, err := CreateThing(conn, CreateParams{Title: "with body", Body: NewProseLiteral("real body")})
	require.NoError(t, err)

	for _, id := range []string{noBody.ID, withBody.ID} {
		got, err := GetThing(conn, id)
		require.NoError(t, err)
		assert.Equal(t, Frontier("observed"), got.Frontier)
	}
}

func TestFrontier_BlockedByOpenBlocker(t *testing.T) {
	_, conn := connForTest(t)

	blocker := mkReady(t, conn, "blocker")
	blocked := mkReady(t, conn, "blocked")

	_, _, err := CreateEdge(conn, blocker.ID, blocked.ID, CreateEdgeParams{Type: "blocks"})
	require.NoError(t, err)

	got, err := GetThing(conn, blocked.ID)
	require.NoError(t, err)
	assert.Equal(t, FrontierBlocked, got.Frontier)
}

func TestFrontier_NotBlockedByDoneBlocker(t *testing.T) {
	_, conn := connForTest(t)

	blocker := mkReady(t, conn, "blocker")
	blocked := mkReady(t, conn, "blocked")

	_, _, err := CreateEdge(conn, blocker.ID, blocked.ID, CreateEdgeParams{Type: "blocks"})
	require.NoError(t, err)

	doneStatus := Status("done")
	_, _, err = UpdateThing(conn, blocker.ID, UpdateParams{Status: &doneStatus, Message: "shipped"})
	require.NoError(t, err)

	got, err := GetThing(conn, blocked.ID)
	require.NoError(t, err)
	assert.Equal(t, FrontierReady, got.Frontier)
	assert.Empty(t, got.FrontierReasons, "a done blocker is terminal, so it names no reason")
}

// A target with a goal (not evidence) and an open incoming addresses edge is
// already being worked, so it derives blocked, not ready — picking it up would
// duplicate the addresser. Once the addresser lands terminal it returns to
// ready. (This is decision #3; auto-closing evidence targets is separate.)
func TestFrontier_OpenAddresserBlocks(t *testing.T) {
	_, conn := connForTest(t)

	motivation := mkReady(t, conn, "motivation")
	plan := mkReady(t, conn, "plan")
	// Plan addresses motivation (motivation -> plan via incoming addresses).
	_, _, err := CreateEdge(conn, plan.ID, motivation.ID, CreateEdgeParams{Type: "addresses"})
	require.NoError(t, err)

	got, err := GetThing(conn, motivation.ID)
	require.NoError(t, err)
	assert.Equal(t, FrontierBlocked, got.Frontier, "an open addresser suppresses readiness")

	// The addresser lands: the target with a goal returns to ready.
	done := Status("done")
	_, _, err = UpdateThing(conn, plan.ID, UpdateParams{Status: &done, Message: "shipped"})
	require.NoError(t, err)

	got, err = GetThing(conn, motivation.ID)
	require.NoError(t, err)
	assert.Equal(t, FrontierReady, got.Frontier, "target returns to ready once the addresser lands")
	assert.Empty(t, got.FrontierReasons, "a done addresser is terminal, so it names no reason")
}

// A canceled addresser is terminal, so it does not suppress readiness — mirrors
// the evidence-closure rule where canceled addressers don't count.
func TestFrontier_CanceledAddresserDoesNotBlock(t *testing.T) {
	_, conn := connForTest(t)

	motivation := mkReady(t, conn, "motivation")
	plan := mkReady(t, conn, "abandoned plan")
	_, _, err := CreateEdge(conn, plan.ID, motivation.ID, CreateEdgeParams{Type: "addresses"})
	require.NoError(t, err)
	canceled := Status("canceled")
	_, _, err = UpdateThing(conn, plan.ID, UpdateParams{Status: &canceled, Message: "dropped"})
	require.NoError(t, err)

	got, err := GetThing(conn, motivation.ID)
	require.NoError(t, err)
	assert.Equal(t, FrontierReady, got.Frontier, "a canceled-only addresser leaves the target ready")
	assert.Empty(t, got.FrontierReasons, "a canceled addresser names no reason")
}

// A tangential `relates_to` edge is not an addresser and must not suppress
// readiness. (child_of and addresses do gate; see their own tests.)
func TestFrontier_RelatesToDoesNotBlock(t *testing.T) {
	_, conn := connForTest(t)

	motivation := mkReady(t, conn, "motivation")
	other := mkReady(t, conn, "other")
	_, _, err := CreateEdge(conn, other.ID, motivation.ID, CreateEdgeParams{Type: "relates_to"})
	require.NoError(t, err)

	got, err := GetThing(conn, motivation.ID)
	require.NoError(t, err)
	assert.Equal(t, FrontierReady, got.Frontier)
}

// The bulk (list) path must derive blocked for a target with a goal and an open
// addresser, matching the single-thing path.
func TestFrontier_OpenAddresserBlocksBulk(t *testing.T) {
	_, conn := connForTest(t)

	motivation := mkReady(t, conn, "motivation")
	plan := mkReady(t, conn, "plan")
	_, _, err := CreateEdge(conn, plan.ID, motivation.ID, CreateEdgeParams{Type: "addresses"})
	require.NoError(t, err)

	things, err := ListThings(conn, ListParams{})
	require.NoError(t, err)
	byID := map[string]Frontier{}
	for _, th := range things {
		byID[th.ID] = th.Frontier
	}
	assert.Equal(t, FrontierBlocked, byID[motivation.ID], "bulk path suppresses readiness for an open addresser")
	assert.Equal(t, FrontierReady, byID[plan.ID], "the addresser itself stays ready")
}

func TestFrontier_MirrorsTerminalStatus(t *testing.T) {
	_, conn := connForTest(t)

	thing, err := CreateThing(conn, CreateParams{Title: "done thing", Body: NewProseLiteral("x"), Status: "done", Message: "shipped"})
	require.NoError(t, err)

	got, err := GetThing(conn, thing.ID)
	require.NoError(t, err)
	assert.Equal(t, Frontier("done"), got.Frontier)
}

func TestFrontier_MirrorsSubmitted(t *testing.T) {
	_, conn := connForTest(t)

	thing := mkReady(t, conn, "submitted thing")
	submitted := Status("submitted")
	_, _, err := UpdateThing(conn, thing.ID, UpdateParams{Status: &submitted})
	require.NoError(t, err)

	got, err := GetThing(conn, thing.ID)
	require.NoError(t, err)
	assert.Equal(t, Frontier("submitted"), got.Frontier)
}

func TestFrontier_ListPopulates(t *testing.T) {
	_, conn := connForTest(t)

	blocker := mkReady(t, conn, "blocker")
	blocked := mkReady(t, conn, "blocked")
	_, _, err := CreateEdge(conn, blocker.ID, blocked.ID, CreateEdgeParams{Type: "blocks"})
	require.NoError(t, err)

	observed, err := CreateThing(conn, CreateParams{Title: "no outcome"})
	require.NoError(t, err)

	things, err := ListThings(conn, ListParams{})
	require.NoError(t, err)

	byID := map[string]Frontier{}
	for _, th := range things {
		byID[th.ID] = th.Frontier
	}
	assert.Equal(t, FrontierReady, byID[blocker.ID])
	assert.Equal(t, FrontierBlocked, byID[blocked.ID])
	assert.Equal(t, Frontier("observed"), byID[observed.ID])
}

// mkEvidence creates goalless work — the canonical "evidence" shape. It stays
// observed and mirrors through until its addressing work lands.
func mkEvidence(t *testing.T, conn *sqlite.Conn, title string) Thing {
	t.Helper()
	th, err := CreateThing(conn, CreateParams{Title: title, Body: NewProseLiteral("x")})
	require.NoError(t, err)
	return th
}

func TestFrontier_OpenChildBlocksParent(t *testing.T) {
	_, conn := connForTest(t)

	parent := mkReady(t, conn, "parent")
	child := mkReady(t, conn, "child")
	_, _, err := CreateEdge(conn, child.ID, parent.ID, CreateEdgeParams{Type: "child_of"})
	require.NoError(t, err)

	got, err := GetThing(conn, parent.ID)
	require.NoError(t, err)
	assert.Equal(t, FrontierBlocked, got.Frontier, "parent with an open child is not pickable")
}

func TestFrontier_ClosedChildUnblocksParent(t *testing.T) {
	_, conn := connForTest(t)

	parent := mkReady(t, conn, "parent")
	child := mkReady(t, conn, "child")
	_, _, err := CreateEdge(conn, child.ID, parent.ID, CreateEdgeParams{Type: "child_of"})
	require.NoError(t, err)

	done := Status("done")
	_, _, err = UpdateThing(conn, child.ID, UpdateParams{Status: &done, Message: "shipped"})
	require.NoError(t, err)

	got, err := GetThing(conn, parent.ID)
	require.NoError(t, err)
	assert.Equal(t, FrontierReady, got.Frontier, "parent becomes pickable once its child lands")
	assert.Empty(t, got.FrontierReasons, "a done child names no reason")
}

func TestFrontier_EvidenceAddressedWhenWorkLands(t *testing.T) {
	_, conn := connForTest(t)

	evidence := mkEvidence(t, conn, "a complaint")
	plan := mkReady(t, conn, "the fix")
	// plan addresses evidence (evidence -> plan via incoming addressed_by).
	_, _, err := CreateEdge(conn, plan.ID, evidence.ID, CreateEdgeParams{Type: "addresses"})
	require.NoError(t, err)

	// While the plan is open the evidence is not yet addressed; it mirrors observed.
	got, err := GetThing(conn, evidence.ID)
	require.NoError(t, err)
	assert.Equal(t, Frontier("observed"), got.Frontier)

	done := Status("done")
	_, _, err = UpdateThing(conn, plan.ID, UpdateParams{Status: &done, Message: "shipped"})
	require.NoError(t, err)

	got, err = GetThing(conn, evidence.ID)
	require.NoError(t, err)
	assert.Equal(t, FrontierAddressed, got.Frontier, "evidence closes when all addressing work lands")
}

func TestFrontier_EvidenceNotAddressedWhileOneAddresserOpen(t *testing.T) {
	_, conn := connForTest(t)

	evidence := mkEvidence(t, conn, "a complaint")
	done := mkReady(t, conn, "done fix")
	open := mkReady(t, conn, "open fix")
	for _, p := range []Thing{done, open} {
		_, _, err := CreateEdge(conn, p.ID, evidence.ID, CreateEdgeParams{Type: "addresses"})
		require.NoError(t, err)
	}
	d := Status("done")
	_, _, err := UpdateThing(conn, done.ID, UpdateParams{Status: &d, Message: "shipped"})
	require.NoError(t, err)

	got, err := GetThing(conn, evidence.ID)
	require.NoError(t, err)
	assert.Equal(t, Frontier("observed"), got.Frontier, "one open addresser keeps evidence un-addressed")
}

func TestFrontier_CanceledAddresserDoesNotCount(t *testing.T) {
	// Closure ignores canceled addressers: a canceled addresser alone never
	// addresses evidence (nothing landed), and it doesn't hold evidence open
	// once a real addresser lands done.
	_, conn := connForTest(t)

	evidence := mkEvidence(t, conn, "a complaint")
	canceled := mkReady(t, conn, "abandoned fix")
	_, _, err := CreateEdge(conn, canceled.ID, evidence.ID, CreateEdgeParams{Type: "addresses"})
	require.NoError(t, err)
	c := Status("canceled")
	_, _, err = UpdateThing(conn, canceled.ID, UpdateParams{Status: &c, Message: "dropped"})
	require.NoError(t, err)

	got, err := GetThing(conn, evidence.ID)
	require.NoError(t, err)
	assert.Equal(t, Frontier("observed"), got.Frontier, "a canceled addresser doesn't address anything")

	done := mkReady(t, conn, "real fix")
	_, _, err = CreateEdge(conn, done.ID, evidence.ID, CreateEdgeParams{Type: "addresses"})
	require.NoError(t, err)
	d := Status("done")
	_, _, err = UpdateThing(conn, done.ID, UpdateParams{Status: &d, Message: "shipped"})
	require.NoError(t, err)

	got, err = GetThing(conn, evidence.ID)
	require.NoError(t, err)
	assert.Equal(t, FrontierAddressed, got.Frontier, "the canceled addresser is ignored; the done one closes it")
}

func TestFrontier_WorkWithOutcomeNeverReadsAddressed(t *testing.T) {
	// addressed is evidence-only. A normal work item with an outcome and a done
	// addresser stays ready, not addressed.
	_, conn := connForTest(t)

	work := mkReady(t, conn, "real work")
	fix := mkReady(t, conn, "fix")
	_, _, err := CreateEdge(conn, fix.ID, work.ID, CreateEdgeParams{Type: "addresses"})
	require.NoError(t, err)
	d := Status("done")
	_, _, err = UpdateThing(conn, fix.ID, UpdateParams{Status: &d, Message: "shipped"})
	require.NoError(t, err)

	got, err := GetThing(conn, work.ID)
	require.NoError(t, err)
	assert.Equal(t, FrontierReady, got.Frontier)
}

// TestFrontier_ReviewableRollsUpChildOf covers the reviewable rollup: own
// goals achieved & fresh AND every child_of child terminal. A committed child
// (an approved goal) still open blocks the parent outright — not just short of
// eligible, as contributes_to used to leave it; reviewable rolls up over
// child_of now, not contributes_to (see edge.go).
func TestFrontier_ReviewableRollsUpChildOf(t *testing.T) {
	_, conn := connForTest(t)

	parent := mkReady(t, conn, "parent")
	c1 := mkReady(t, conn, "c1")
	c2 := mkReady(t, conn, "c2")
	for _, c := range []Thing{c1, c2} {
		_, _, err := CreateEdge(conn, c.ID, parent.ID, CreateEdgeParams{Type: "child_of"})
		require.NoError(t, err)
	}

	// One committed child still open → the parent is blocked outright.
	done := Status("done")
	_, _, err := UpdateThing(conn, c1.ID, UpdateParams{Status: &done, Message: "shipped"})
	require.NoError(t, err)
	got, err := GetThing(conn, parent.ID)
	require.NoError(t, err)
	assert.Equal(t, FrontierBlocked, got.Frontier, "one committed child still open blocks the parent")

	// All children terminal (one done, one canceled), but the parent's own goal
	// is only approved, not achieved yet → ready, not reviewable.
	canceled := Status("canceled")
	_, _, err = UpdateThing(conn, c2.ID, UpdateParams{Status: &canceled, Message: "dropped"})
	require.NoError(t, err)
	got, err = GetThing(conn, parent.ID)
	require.NoError(t, err)
	assert.Equal(t, FrontierReady, got.Frontier, "children terminal but own goal not yet achieved -> ready")

	// The parent's own goal stamped achieved → reviewable.
	parent = stampFirstGoalAchieved(t, conn, parent)
	got, err = GetThing(conn, parent.ID)
	require.NoError(t, err)
	assert.Equal(t, FrontierReviewable, got.Frontier, "own goal achieved & fresh, children terminal -> reviewable")
}

// TestFrontier_EvidenceChildDoesNotBlockParent covers the goal-shaped child
// blocking rule: a non-terminal child_of child with no approved goal (raw
// evidence) never blocks its parent or suppresses reviewable — only committed
// work (an approved/achieved goal) does.
func TestFrontier_EvidenceChildDoesNotBlockParent(t *testing.T) {
	_, conn := connForTest(t)

	parent := mkReady(t, conn, "parent")
	parent = stampFirstGoalAchieved(t, conn, parent)
	evidence := mkEvidence(t, conn, "raw evidence")
	_, _, err := CreateEdge(conn, evidence.ID, parent.ID, CreateEdgeParams{Type: "child_of"})
	require.NoError(t, err)

	got, err := GetThing(conn, parent.ID)
	require.NoError(t, err)
	assert.Equal(t, FrontierReviewable, got.Frontier, "a non-terminal child with no approved goal never blocks or suppresses reviewable")
	assert.Empty(t, got.FrontierReasons)
}

func TestFrontier_ReviewableAndBulkAgree(t *testing.T) {
	// The bulk (list) path must derive the same states as the single-thing path.
	_, conn := connForTest(t)

	milestone := mkReady(t, conn, "milestone")
	milestone = stampFirstGoalAchieved(t, conn, milestone)
	evidence := mkEvidence(t, conn, "evidence")
	fix := mkReady(t, conn, "fix")
	_, _, err := CreateEdge(conn, fix.ID, evidence.ID, CreateEdgeParams{Type: "addresses"})
	require.NoError(t, err)
	d := Status("done")
	_, _, err = UpdateThing(conn, fix.ID, UpdateParams{Status: &d, Message: "shipped"})
	require.NoError(t, err)

	// The evidence auto-closes to done when its addresser lands, so include done in
	// the filter to surface it. Its stored status is done, but the bulk path still
	// derives `addressed` (the backstop) since it remains goalless and fully
	// addressed — proving bulk and single-thing agree on that derivation.
	things, err := ListThings(conn, ListParams{Status: []Status{"observed", "planned", "active", "submitted", "done"}})
	require.NoError(t, err)
	byID := map[string]Frontier{}
	for _, th := range things {
		byID[th.ID] = th.Frontier
	}
	assert.Equal(t, FrontierReviewable, byID[milestone.ID])
	assert.Equal(t, FrontierAddressed, byID[evidence.ID])

	storedEvidence, err := GetThing(conn, evidence.ID)
	require.NoError(t, err)
	assert.Equal(t, StatusDone, storedEvidence.Status, "addressed evidence is stored done, not just derived")
}

func TestFrontier_MirrorsCanceled(t *testing.T) {
	_, conn := connForTest(t)

	thing, err := CreateThing(conn, CreateParams{Title: "abandoned", Body: NewProseLiteral("x"), Status: "canceled", Message: "no longer needed"})
	require.NoError(t, err)

	got, err := GetThing(conn, thing.ID)
	require.NoError(t, err)
	assert.Equal(t, Frontier("canceled"), got.Frontier)
}

// The blocked/reviewable branches gate on the actionable (planned-only) guard,
// and active is not actionable. So an active thing with an open blocker mirrors to
// `active`, not `blocked` — the accepted edge case: it is already being worked, so
// its frontier shape is moot. (A planned thing with the same blocker still derives
// `blocked`; see TestFrontier_BlockedByOpenBlocker.)
func TestFrontier_ActiveIgnoresOpenBlocker(t *testing.T) {
	_, conn := connForTest(t)

	blocker := mkReady(t, conn, "blocker")
	blocked := mkReady(t, conn, "blocked")
	_, _, err := CreateEdge(conn, blocker.ID, blocked.ID, CreateEdgeParams{Type: "blocks"})
	require.NoError(t, err)

	active := Status("active")
	_, _, err = UpdateThing(conn, blocked.ID, UpdateParams{Status: &active})
	require.NoError(t, err)

	got, err := GetThing(conn, blocked.ID)
	require.NoError(t, err)
	assert.Equal(t, FrontierActive, got.Frontier)
}

// The open-child branch of the actionable (planned-only) guard: an active parent
// with an open child mirrors to `active`, not `blocked` (contrast
// TestFrontier_OpenChildBlocksParent, where the planned parent derives `blocked`).
func TestFrontier_ActiveIgnoresOpenChild(t *testing.T) {
	_, conn := connForTest(t)

	parent := mkReady(t, conn, "parent")
	child := mkReady(t, conn, "child")
	_, _, err := CreateEdge(conn, child.ID, parent.ID, CreateEdgeParams{Type: "child_of"})
	require.NoError(t, err)

	active := Status("active")
	_, _, err = UpdateThing(conn, parent.ID, UpdateParams{Status: &active})
	require.NoError(t, err)

	got, err := GetThing(conn, parent.ID)
	require.NoError(t, err)
	assert.Equal(t, FrontierActive, got.Frontier, "active parent with an open child mirrors active, not blocked")
}

// The reviewable branch of the actionable (planned-only) guard: an active
// container whose own goal is achieved and whose children are all terminal mirrors
// to `active`, not `reviewable` (contrast TestFrontier_ReviewableRollsUpChildOf,
// the planned case).
func TestFrontier_ActiveContainerNotReviewable(t *testing.T) {
	_, conn := connForTest(t)

	milestone := mkReady(t, conn, "milestone")
	milestone = stampFirstGoalAchieved(t, conn, milestone)
	c1 := mkReady(t, conn, "c1")
	_, _, err := CreateEdge(conn, c1.ID, milestone.ID, CreateEdgeParams{Type: "child_of"})
	require.NoError(t, err)

	done := Status("done")
	_, _, err = UpdateThing(conn, c1.ID, UpdateParams{Status: &done, Message: "shipped"})
	require.NoError(t, err)
	active := Status("active")
	_, _, err = UpdateThing(conn, milestone.ID, UpdateParams{Status: &active})
	require.NoError(t, err)

	got, err := GetThing(conn, milestone.ID)
	require.NoError(t, err)
	assert.Equal(t, FrontierActive, got.Frontier, "active container mirrors active, not reviewable")
}

func TestFrontier_NotBlockedByCanceledBlocker(t *testing.T) {
	_, conn := connForTest(t)

	blocker := mkReady(t, conn, "blocker")
	blocked := mkReady(t, conn, "blocked")
	_, _, err := CreateEdge(conn, blocker.ID, blocked.ID, CreateEdgeParams{Type: "blocks"})
	require.NoError(t, err)

	canceled := Status("canceled")
	_, _, err = UpdateThing(conn, blocker.ID, UpdateParams{Status: &canceled, Message: "dropped"})
	require.NoError(t, err)

	got, err := GetThing(conn, blocked.ID)
	require.NoError(t, err)
	assert.Equal(t, FrontierReady, got.Frontier)
	assert.Empty(t, got.FrontierReasons, "a canceled blocker names no reason")
}

func TestFrontier_GetThingByPrefix(t *testing.T) {
	_, conn := connForTest(t)

	thing := mkReady(t, conn, "p")
	got, err := GetThingByPrefix(conn, thing.ID[:8])
	require.NoError(t, err)
	assert.Equal(t, FrontierReady, got.Frontier)
}

func TestFrontier_BlockedReasonsNameOpenSource(t *testing.T) {
	cases := []struct {
		name       string
		edgeType   EdgeType
		reasonType FrontierReasonType
	}{
		{"open blocker", "blocks", FrontierReasonOpenBlocker},
		{"open child", "child_of", FrontierReasonOpenChild},
		{"open addresser", "addresses", FrontierReasonOpenAddresser},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			_, conn := connForTest(t)

			source := mkReady(t, conn, "source")
			target := mkReady(t, conn, "target")
			_, _, err := CreateEdge(conn, source.ID, target.ID, CreateEdgeParams{Type: tc.edgeType})
			require.NoError(t, err)

			want := []FrontierReason{{Type: tc.reasonType, ThingID: source.ID}}

			got, err := GetThing(conn, target.ID)
			require.NoError(t, err)
			assert.Equal(t, FrontierBlocked, got.Frontier)
			assert.Equal(t, want, got.FrontierReasons)

			// The bulk (list) path must agree.
			things, err := ListThings(conn, ListParams{})
			require.NoError(t, err)
			byID := map[string]Thing{}
			for _, th := range things {
				byID[th.ID] = th
			}
			assert.Equal(t, want, byID[target.ID].FrontierReasons)
		})
	}
}

// Multiple offending edges of the same and different types all surface, sorted
// by type then by thing_id — deterministic regardless of derivation path (the
// bulk SQL path has no natural row order).
func TestFrontier_BlockedReasonsCollectAll(t *testing.T) {
	_, conn := connForTest(t)

	target := mkReady(t, conn, "target")
	blockerA := mkReady(t, conn, "blockerA")
	blockerB := mkReady(t, conn, "blockerB")
	child := mkReady(t, conn, "child")
	addresser := mkReady(t, conn, "addresser")

	_, _, err := CreateEdge(conn, blockerA.ID, target.ID, CreateEdgeParams{Type: "blocks"})
	require.NoError(t, err)
	_, _, err = CreateEdge(conn, blockerB.ID, target.ID, CreateEdgeParams{Type: "blocks"})
	require.NoError(t, err)
	_, _, err = CreateEdge(conn, child.ID, target.ID, CreateEdgeParams{Type: "child_of"})
	require.NoError(t, err)
	_, _, err = CreateEdge(conn, addresser.ID, target.ID, CreateEdgeParams{Type: "addresses"})
	require.NoError(t, err)

	got, err := GetThing(conn, target.ID)
	require.NoError(t, err)
	assert.Equal(t, FrontierBlocked, got.Frontier)

	wantBlockers := []string{blockerA.ID, blockerB.ID}
	sort.Strings(wantBlockers)
	want := []FrontierReason{
		{Type: FrontierReasonOpenBlocker, ThingID: wantBlockers[0]},
		{Type: FrontierReasonOpenBlocker, ThingID: wantBlockers[1]},
		{Type: FrontierReasonOpenChild, ThingID: child.ID},
		{Type: FrontierReasonOpenAddresser, ThingID: addresser.ID},
	}
	assert.Equal(t, want, got.FrontierReasons)

	things, err := ListThings(conn, ListParams{})
	require.NoError(t, err)
	byID := map[string]Thing{}
	for _, th := range things {
		byID[th.ID] = th
	}
	assert.Equal(t, want, byID[target.ID].FrontierReasons, "bulk path agrees with single-thing path")
}

// An unapproved goal coexists with an edge-derived blocked reason (both surface
// together, goals last per the reason ordering), and the single-thing path
// (GetThing, reading t.Goals) agrees with the bulk path (ListThings, reading
// attachGoalsBulk's output) — the same convergence TestFrontier_
// BlockedReasonsCollectAll proves for the edge-derived reason types.
func TestFrontier_GoalUnapprovedReasonBulkAndSingleAgree(t *testing.T) {
	_, conn := connForTest(t)

	target := mkReady(t, conn, "target")
	blocker := mkReady(t, conn, "blocker")
	_, _, err := CreateEdge(conn, blocker.ID, target.ID, CreateEdgeParams{Type: "blocks"})
	require.NoError(t, err)

	// A second, still-unstamped goal alongside the first (already approved via
	// mkReady): CreateGoal appends rather than redeclaring the whole set (unlike
	// UpdateThing's Goals field, which tombstones and replaces), so this is the
	// only way to reach "one goal approved, one not" on the same thing. Exercises
	// "every live goal must clear the gate, not just one" through the
	// single-thing path, not only ListReady's bulk SQL.
	_, err = CreateGoal(conn, target.ID, CreateGoalParams{Outcome: "o2", Verification: "v2"})
	require.NoError(t, err)

	updated, err := GetThing(conn, target.ID)
	require.NoError(t, err)
	require.Len(t, updated.Goals, 2)
	var secondGoalID string
	for _, g := range updated.Goals {
		if g.State == "declared" {
			secondGoalID = g.ID
		}
	}
	require.NotEmpty(t, secondGoalID, "expected the freshly-authored second goal to read declared")

	want := []FrontierReason{
		{Type: FrontierReasonOpenBlocker, ThingID: blocker.ID},
		{Type: FrontierReasonGoalUnapproved, ThingID: secondGoalID},
	}
	assert.Equal(t, FrontierBlocked, updated.Frontier)
	assert.Equal(t, want, updated.FrontierReasons)

	things, err := ListThings(conn, ListParams{})
	require.NoError(t, err)
	byID := map[string]Thing{}
	for _, th := range things {
		byID[th.ID] = th
	}
	assert.Equal(t, want, byID[target.ID].FrontierReasons, "bulk path agrees with single-thing path")
}

func TestFrontier_ReadyHasNoReasons(t *testing.T) {
	_, conn := connForTest(t)

	thing := mkReady(t, conn, "ready thing")
	got, err := GetThing(conn, thing.ID)
	require.NoError(t, err)
	assert.Equal(t, FrontierReady, got.Frontier)
	assert.Empty(t, got.FrontierReasons)

	things, err := ListThings(conn, ListParams{})
	require.NoError(t, err)
	require.Len(t, things, 1)
	assert.Empty(t, things[0].FrontierReasons)
}

// reviewable and addressed carry no reasons yet (Chunk 1 populates blocked
// reasons only; the richer vocabulary lands with Chunk 2).
func TestFrontier_ReviewableHasNoReasons(t *testing.T) {
	_, conn := connForTest(t)

	milestone := mkReady(t, conn, "milestone")
	milestone = stampFirstGoalAchieved(t, conn, milestone)
	c1 := mkReady(t, conn, "c1")
	_, _, err := CreateEdge(conn, c1.ID, milestone.ID, CreateEdgeParams{Type: "child_of"})
	require.NoError(t, err)
	done := Status("done")
	_, _, err = UpdateThing(conn, c1.ID, UpdateParams{Status: &done, Message: "shipped"})
	require.NoError(t, err)

	got, err := GetThing(conn, milestone.ID)
	require.NoError(t, err)
	assert.Equal(t, FrontierReviewable, got.Frontier)
	assert.Empty(t, got.FrontierReasons)
}

func TestFrontier_AddressedHasNoReasons(t *testing.T) {
	_, conn := connForTest(t)

	evidence := mkEvidence(t, conn, "a complaint")
	plan := mkReady(t, conn, "the fix")
	_, _, err := CreateEdge(conn, plan.ID, evidence.ID, CreateEdgeParams{Type: "addresses"})
	require.NoError(t, err)
	done := Status("done")
	_, _, err = UpdateThing(conn, plan.ID, UpdateParams{Status: &done, Message: "shipped"})
	require.NoError(t, err)

	got, err := GetThing(conn, evidence.ID)
	require.NoError(t, err)
	assert.Equal(t, FrontierAddressed, got.Frontier)
	assert.Empty(t, got.FrontierReasons)
}

// TestFrontier_AddressedEvidenceGoalCountGate is the regression for
// nacyjna0xswj89ca: the addressed-evidence auto-close must gate on "no live
// goal", not on a blank outcome column (the column is gone as of migration 021).
// A thing with a real, unapproved goal is NOT evidence — its last addresser
// landing done must NOT auto-close it, or it silently skips review and lands done.
// A goalless sibling in the exact same shape SHOULD auto-close. The two together
// isolate the goal-count gate: removing it (letting evidence_closed fire for a
// goal-bearing thing) turns the first assertion red.
func TestFrontier_AddressedEvidenceGoalCountGate(t *testing.T) {
	_, conn := connForTest(t)

	// T: planned with one still-declared (unapproved) goal -> frontier blocked.
	target, err := CreateThing(conn, CreateParams{
		Title: "goal-bearing target", Body: NewProseLiteral("x"), Status: "planned",
		Goals: []GoalDeclaration{{Outcome: "o", Verification: "v"}},
	})
	require.NoError(t, err)
	require.Len(t, target.Goals, 1)
	require.Equal(t, "declared", target.Goals[0].State, "the goal starts unapproved")

	before, err := GetThing(conn, target.ID)
	require.NoError(t, err)
	require.Equal(t, FrontierBlocked, before.Frontier, "an unapproved goal blocks the target")

	// A fix addresses T and lands done.
	targetFix := mkReady(t, conn, "fix for the target")
	link(t, conn, targetFix.ID, target.ID, "addresses")

	// Sibling: goalless evidence in the SAME addressed-by-a-done-fix shape.
	sibling := mkEvidence(t, conn, "goalless sibling")
	siblingFix := mkReady(t, conn, "fix for the sibling")
	link(t, conn, siblingFix.ID, sibling.ID, "addresses")

	setStatus(t, conn, targetFix.ID, "done")
	setStatus(t, conn, siblingFix.ID, "done")

	// T must stay non-terminal: a real goal means it is not evidence and never
	// auto-closes. Status still planned, goal still declared.
	gotTarget, err := GetThing(conn, target.ID)
	require.NoError(t, err)
	assert.Equal(t, StatusPlanned, gotTarget.Status, "a goal-bearing target must not auto-close when its addresser lands")
	require.Len(t, gotTarget.Goals, 1)
	assert.Equal(t, "declared", gotTarget.Goals[0].State, "the goal stays unreviewed")
	assert.NotEqual(t, FrontierAddressed, gotTarget.Frontier, "a goal-bearing thing never reads addressed")

	// The goalless sibling DID auto-close to done and derives addressed.
	gotSibling, err := GetThing(conn, sibling.ID)
	require.NoError(t, err)
	assert.Equal(t, StatusDone, gotSibling.Status, "goalless evidence auto-closes when its lone addresser lands")
	assert.Equal(t, FrontierAddressed, gotSibling.Frontier)
}

// TestFrontier_StaleApprovalReadsBlockedThroughGetThingAndListThings covers the
// same staleness rule TestReadyGoalApprovalGates proves through ready.go's
// transitive CTE walk, but here through attachFrontierBulk/GetThing/ListThings —
// the things_frontier/frontier_reasons views' blocked branch (migration 024),
// which frontier_test.go otherwise never drives with a stale goal. Swapping
// is_stale=1 to 0 in that branch would go unnoticed without this.
func TestFrontier_StaleApprovalReadsBlockedThroughGetThingAndListThings(t *testing.T) {
	_, conn := connForTest(t)

	thing := mkReady(t, conn, "leaf")
	got, err := GetThing(conn, thing.ID)
	require.NoError(t, err)
	assert.Equal(t, FrontierReady, got.Frontier, "approved and fresh: ready")

	goalID := thing.Goals[0].ID
	_, _, err = UpdateThing(conn, thing.ID, UpdateParams{
		Goals: &[]GoalDeclaration{{ID: new(goalID), Outcome: "a materially different value"}}})
	require.NoError(t, err)

	got, err = GetThing(conn, thing.ID)
	require.NoError(t, err)
	assert.Equal(t, FrontierBlocked, got.Frontier, "editing the approved goal's text stales it: blocked, via GetThing")
	assert.Equal(t, []FrontierReason{{Type: FrontierReasonGoalUnapproved, ThingID: goalID}}, got.FrontierReasons)

	things, err := ListThings(conn, ListParams{})
	require.NoError(t, err)
	byID := map[string]Thing{}
	for _, th := range things {
		byID[th.ID] = th
	}
	assert.Equal(t, FrontierBlocked, byID[thing.ID].Frontier, "bulk path (ListThings) agrees: blocked, via attachFrontierBulk")
	assert.Equal(t, []FrontierReason{{Type: FrontierReasonGoalUnapproved, ThingID: goalID}}, byID[thing.ID].FrontierReasons)
}

// TestFrontier_ZeroLiveGoalsBlocksPlanned drives migration 024's
// `OR NOT EXISTS (SELECT 1 FROM goals_current g WHERE g.thing_id = t.id)` branch
// of things_frontier's blocked predicate: a planned thing with zero live goals.
// The CLI declaration gate (StatusRequiresDeclaration) makes this unreachable
// through CreateThing/UpdateThing, but it is still a real branch in the view —
// reachable today only via a raw row (a legacy/pre-gate row, or one synced in
// from an older peer). Inserted directly with SQL, bypassing the gate.
func TestFrontier_ZeroLiveGoalsBlocksPlanned(t *testing.T) {
	_, conn := connForTest(t)

	nowMs := time.Now().UnixMilli()
	const thingID = "goalless-planned-raw-row"
	require.NoError(t, Exec(conn,
		"INSERT INTO things (id, title, body, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
		thingID, "goalless planned row", "x", "planned", nowMs, nowMs))

	got, err := GetThing(conn, thingID)
	require.NoError(t, err)
	require.Empty(t, got.Goals, "no goal rows exist for this thing")
	assert.Equal(t, FrontierBlocked, got.Frontier, "planned with zero live goals: blocked")
	assert.Empty(t, got.FrontierReasons, "the zero-goal branch names no offending source (no goal id to name)")

	things, err := ListThings(conn, ListParams{})
	require.NoError(t, err)
	byID := map[string]Thing{}
	for _, th := range things {
		byID[th.ID] = th
	}
	assert.Equal(t, FrontierBlocked, byID[thingID].Frontier, "bulk path agrees")
}

func TestFrontier_ListBulkManyRows(t *testing.T) {
	// Behavior smoke at scale: 100 things sharing one blocker all resolve
	// to blocked. The bulk path reads the things_frontier view in one IN-list
	// pass (attachFrontierBulk); this exercises that code path.
	_, conn := connForTest(t)

	blocker := mkReady(t, conn, "blocker")

	for range 100 {
		thing := mkReady(t, conn, "blocked")
		_, _, err := CreateEdge(conn, blocker.ID, thing.ID, CreateEdgeParams{Type: "blocks"})
		require.NoError(t, err)
	}

	things, err := ListThings(conn, ListParams{})
	require.NoError(t, err)
	require.Len(t, things, 101)

	blockedCount := 0
	for _, th := range things {
		if th.Frontier == FrontierBlocked {
			blockedCount++
		}
	}
	assert.Equal(t, 100, blockedCount)
}
