package db

import (
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"zombiezen.com/go/sqlite"
)

// mkReady creates a planned thing with an outcome and conditions — the canonical
// "ready" shape under the status-progression model: planned with a full
// declaration and no unfinished blockers. Also serves as a generic non-terminal
// blocker.
func mkReady(t *testing.T, conn *sqlite.Conn, title string) Thing {
	t.Helper()
	th, err := CreateThing(conn, CreateParams{
		Type: ThingTypeWork, Title: title, Body: NewProseLiteral("x"), Status: "planned", Outcome: NewProseLiteral("o"), Conditions: NewProseLiteral("c"),
	})
	require.NoError(t, err)
	return th
}

func TestEffectiveStatus_PlannedIsReady(t *testing.T) {
	_, conn := connForTest(t)

	thing := mkReady(t, conn, "planned task")
	got, err := GetThing(conn, thing.ID)
	require.NoError(t, err)
	assert.Equal(t, EffectiveStatusReady, got.EffectiveStatus)
}

// active is in-flight, not pickable: it is not in actionableStatuses, so it
// mirrors to effective_status `active` rather than deriving `ready`.
func TestEffectiveStatus_ActiveMirrors(t *testing.T) {
	_, conn := connForTest(t)

	thing := mkReady(t, conn, "active task")
	active := Status("active")
	_, _, err := UpdateThing(conn, thing.ID, UpdateParams{Status: &active})
	require.NoError(t, err)

	got, err := GetThing(conn, thing.ID)
	require.NoError(t, err)
	assert.Equal(t, EffectiveStatusActive, got.EffectiveStatus)
}

func TestEffectiveStatus_ObservedMirrors(t *testing.T) {
	// observed is the old `unscoped` state, now stored: a captured thing with no
	// outcome. It mirrors through (not actionable), regardless of body content —
	// emptiness no longer drives a derived state.
	_, conn := connForTest(t)

	noBody, err := CreateThing(conn, CreateParams{Type: ThingTypeWork, Title: "no body"})
	require.NoError(t, err)
	withBody, err := CreateThing(conn, CreateParams{Type: ThingTypeWork, Title: "with body", Body: NewProseLiteral("real body")})
	require.NoError(t, err)

	for _, id := range []string{noBody.ID, withBody.ID} {
		got, err := GetThing(conn, id)
		require.NoError(t, err)
		assert.Equal(t, EffectiveStatus("observed"), got.EffectiveStatus)
	}
}

func TestEffectiveStatus_BlockedByOpenBlocker(t *testing.T) {
	_, conn := connForTest(t)

	blocker := mkReady(t, conn, "blocker")
	blocked := mkReady(t, conn, "blocked")

	_, _, err := CreateEdge(conn, blocker.ID, blocked.ID, CreateEdgeParams{Type: "blocks"})
	require.NoError(t, err)

	got, err := GetThing(conn, blocked.ID)
	require.NoError(t, err)
	assert.Equal(t, EffectiveStatusBlocked, got.EffectiveStatus)
}

func TestEffectiveStatus_NotBlockedByDoneBlocker(t *testing.T) {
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
	assert.Equal(t, EffectiveStatusReady, got.EffectiveStatus)
}

// A has-outcome (not evidence) target with an open incoming addresses edge is
// already being worked, so it derives blocked, not ready — picking it up would
// duplicate the addresser. Once the addresser lands terminal it returns to
// ready. (This is decision #3; the auto-close of evidence targets is a separate
// leaf, so this case stays outcome-only.)
func TestEffectiveStatus_OpenAddresserBlocks(t *testing.T) {
	_, conn := connForTest(t)

	motivation := mkReady(t, conn, "motivation")
	plan := mkReady(t, conn, "plan")
	// Plan addresses motivation (motivation -> plan via incoming addresses).
	_, _, err := CreateEdge(conn, plan.ID, motivation.ID, CreateEdgeParams{Type: "addresses"})
	require.NoError(t, err)

	got, err := GetThing(conn, motivation.ID)
	require.NoError(t, err)
	assert.Equal(t, EffectiveStatusBlocked, got.EffectiveStatus, "an open addresser suppresses readiness")

	// The addresser lands: the has-outcome target returns to ready.
	done := Status("done")
	_, _, err = UpdateThing(conn, plan.ID, UpdateParams{Status: &done, Message: "shipped"})
	require.NoError(t, err)

	got, err = GetThing(conn, motivation.ID)
	require.NoError(t, err)
	assert.Equal(t, EffectiveStatusReady, got.EffectiveStatus, "target returns to ready once the addresser lands")
}

// A canceled addresser is terminal, so it does not suppress readiness — mirrors
// the evidence-closure rule where canceled addressers don't count.
func TestEffectiveStatus_CanceledAddresserDoesNotBlock(t *testing.T) {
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
	assert.Equal(t, EffectiveStatusReady, got.EffectiveStatus, "a canceled-only addresser leaves the target ready")
}

// A tangential `relates_to` edge is not an addresser and must not suppress
// readiness. (child_of and addresses do gate; see their own tests.)
func TestEffectiveStatus_RelatesToDoesNotBlock(t *testing.T) {
	_, conn := connForTest(t)

	motivation := mkReady(t, conn, "motivation")
	other := mkReady(t, conn, "other")
	_, _, err := CreateEdge(conn, other.ID, motivation.ID, CreateEdgeParams{Type: "relates_to"})
	require.NoError(t, err)

	got, err := GetThing(conn, motivation.ID)
	require.NoError(t, err)
	assert.Equal(t, EffectiveStatusReady, got.EffectiveStatus)
}

// The bulk (list) path must derive blocked for a has-outcome target with an open
// addresser, matching the single-thing path.
func TestEffectiveStatus_OpenAddresserBlocksBulk(t *testing.T) {
	_, conn := connForTest(t)

	motivation := mkReady(t, conn, "motivation")
	plan := mkReady(t, conn, "plan")
	_, _, err := CreateEdge(conn, plan.ID, motivation.ID, CreateEdgeParams{Type: "addresses"})
	require.NoError(t, err)

	things, err := ListThings(conn, ListParams{})
	require.NoError(t, err)
	byID := map[string]EffectiveStatus{}
	for _, th := range things {
		byID[th.ID] = th.EffectiveStatus
	}
	assert.Equal(t, EffectiveStatusBlocked, byID[motivation.ID], "bulk path suppresses readiness for an open addresser")
	assert.Equal(t, EffectiveStatusReady, byID[plan.ID], "the addresser itself stays ready")
}

func TestEffectiveStatus_MirrorsTerminalStatus(t *testing.T) {
	_, conn := connForTest(t)

	thing, err := CreateThing(conn, CreateParams{
		Type: ThingTypeWork, Title: "done thing", Body: NewProseLiteral("x"), Status: "done", Message: "shipped",
	})
	require.NoError(t, err)

	got, err := GetThing(conn, thing.ID)
	require.NoError(t, err)
	assert.Equal(t, EffectiveStatus("done"), got.EffectiveStatus)
}

func TestEffectiveStatus_MirrorsSubmitted(t *testing.T) {
	_, conn := connForTest(t)

	thing := mkReady(t, conn, "submitted thing")
	submitted := Status("submitted")
	_, _, err := UpdateThing(conn, thing.ID, UpdateParams{Status: &submitted})
	require.NoError(t, err)

	got, err := GetThing(conn, thing.ID)
	require.NoError(t, err)
	assert.Equal(t, EffectiveStatus("submitted"), got.EffectiveStatus)
}

func TestEffectiveStatus_ListPopulates(t *testing.T) {
	_, conn := connForTest(t)

	blocker := mkReady(t, conn, "blocker")
	blocked := mkReady(t, conn, "blocked")
	_, _, err := CreateEdge(conn, blocker.ID, blocked.ID, CreateEdgeParams{Type: "blocks"})
	require.NoError(t, err)

	observed, err := CreateThing(conn, CreateParams{Type: ThingTypeWork, Title: "no outcome"})
	require.NoError(t, err)

	things, err := ListThings(conn, ListParams{})
	require.NoError(t, err)

	byID := map[string]EffectiveStatus{}
	for _, th := range things {
		byID[th.ID] = th.EffectiveStatus
	}
	assert.Equal(t, EffectiveStatusReady, byID[blocker.ID])
	assert.Equal(t, EffectiveStatusBlocked, byID[blocked.ID])
	assert.Equal(t, EffectiveStatus("observed"), byID[observed.ID])
}

// mkEvidence creates outcome-less work — the canonical "evidence" shape. It
// rests at observed (the outcome gate bars any further status) and mirrors
// through until its addressing work lands.
func mkEvidence(t *testing.T, conn *sqlite.Conn, title string) Thing {
	t.Helper()
	th, err := CreateThing(conn, CreateParams{Type: ThingTypeWork, Title: title, Body: NewProseLiteral("x")})
	require.NoError(t, err)
	return th
}

func TestEffectiveStatus_OpenChildBlocksParent(t *testing.T) {
	_, conn := connForTest(t)

	parent := mkReady(t, conn, "parent")
	child := mkReady(t, conn, "child")
	_, _, err := CreateEdge(conn, child.ID, parent.ID, CreateEdgeParams{Type: "child_of"})
	require.NoError(t, err)

	got, err := GetThing(conn, parent.ID)
	require.NoError(t, err)
	assert.Equal(t, EffectiveStatusBlocked, got.EffectiveStatus, "parent with an open child is not pickable")
}

func TestEffectiveStatus_ClosedChildUnblocksParent(t *testing.T) {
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
	assert.Equal(t, EffectiveStatusReady, got.EffectiveStatus, "parent becomes pickable once its child lands")
}

func TestEffectiveStatus_EvidenceAddressedWhenWorkLands(t *testing.T) {
	_, conn := connForTest(t)

	evidence := mkEvidence(t, conn, "a complaint")
	plan := mkReady(t, conn, "the fix")
	// plan addresses evidence (evidence -> plan via incoming addressed_by).
	_, _, err := CreateEdge(conn, plan.ID, evidence.ID, CreateEdgeParams{Type: "addresses"})
	require.NoError(t, err)

	// While the plan is open the evidence is not yet addressed; it mirrors observed.
	got, err := GetThing(conn, evidence.ID)
	require.NoError(t, err)
	assert.Equal(t, EffectiveStatus("observed"), got.EffectiveStatus)

	done := Status("done")
	_, _, err = UpdateThing(conn, plan.ID, UpdateParams{Status: &done, Message: "shipped"})
	require.NoError(t, err)

	got, err = GetThing(conn, evidence.ID)
	require.NoError(t, err)
	assert.Equal(t, EffectiveStatusAddressed, got.EffectiveStatus, "evidence closes when all addressing work lands")
}

func TestEffectiveStatus_EvidenceNotAddressedWhileOneAddresserOpen(t *testing.T) {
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
	assert.Equal(t, EffectiveStatus("observed"), got.EffectiveStatus, "one open addresser keeps evidence un-addressed")
}

func TestEffectiveStatus_CanceledAddresserDoesNotCount(t *testing.T) {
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
	assert.Equal(t, EffectiveStatus("observed"), got.EffectiveStatus, "a canceled addresser doesn't address anything")

	done := mkReady(t, conn, "real fix")
	_, _, err = CreateEdge(conn, done.ID, evidence.ID, CreateEdgeParams{Type: "addresses"})
	require.NoError(t, err)
	d := Status("done")
	_, _, err = UpdateThing(conn, done.ID, UpdateParams{Status: &d, Message: "shipped"})
	require.NoError(t, err)

	got, err = GetThing(conn, evidence.ID)
	require.NoError(t, err)
	assert.Equal(t, EffectiveStatusAddressed, got.EffectiveStatus, "the canceled addresser is ignored; the done one closes it")
}

func TestEffectiveStatus_WorkWithOutcomeNeverReadsAddressed(t *testing.T) {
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
	assert.Equal(t, EffectiveStatusReady, got.EffectiveStatus)
}

func TestEffectiveStatus_ContainerDoneEligible(t *testing.T) {
	_, conn := connForTest(t)

	milestone := mkReady(t, conn, "milestone")
	c1 := mkReady(t, conn, "c1")
	c2 := mkReady(t, conn, "c2")
	for _, c := range []Thing{c1, c2} {
		_, _, err := CreateEdge(conn, c.ID, milestone.ID, CreateEdgeParams{Type: "contributes_to"})
		require.NoError(t, err)
	}

	// One contributor still open → the container is plain ready, not eligible.
	d := Status("done")
	_, _, err := UpdateThing(conn, c1.ID, UpdateParams{Status: &d, Message: "shipped"})
	require.NoError(t, err)
	got, err := GetThing(conn, milestone.ID)
	require.NoError(t, err)
	assert.Equal(t, EffectiveStatusReady, got.EffectiveStatus, "open contributor keeps the container short of done_eligible")

	// All contributors terminal (one done, one canceled) → done_eligible.
	c := Status("canceled")
	_, _, err = UpdateThing(conn, c2.ID, UpdateParams{Status: &c, Message: "dropped"})
	require.NoError(t, err)
	got, err = GetThing(conn, milestone.ID)
	require.NoError(t, err)
	assert.Equal(t, EffectiveStatusDoneEligible, got.EffectiveStatus, "all contributors terminal → human lands the container")
}

func TestEffectiveStatus_DoneEligibleAndBulkAgree(t *testing.T) {
	// The bulk (list) path must derive the same states as the single-thing path.
	_, conn := connForTest(t)

	milestone := mkReady(t, conn, "milestone")
	contributor := mkReady(t, conn, "contributor")
	_, _, err := CreateEdge(conn, contributor.ID, milestone.ID, CreateEdgeParams{Type: "contributes_to"})
	require.NoError(t, err)
	evidence := mkEvidence(t, conn, "evidence")
	fix := mkReady(t, conn, "fix")
	_, _, err = CreateEdge(conn, fix.ID, evidence.ID, CreateEdgeParams{Type: "addresses"})
	require.NoError(t, err)
	d := Status("done")
	for _, id := range []string{contributor.ID, fix.ID} {
		_, _, err = UpdateThing(conn, id, UpdateParams{Status: &d, Message: "shipped"})
		require.NoError(t, err)
	}

	// The evidence auto-closes to done when its addresser lands, so include done in
	// the filter to surface it. Its stored status is done, but the bulk path still
	// derives `addressed` (the backstop) since it remains outcome-less and fully
	// addressed — proving bulk and single-thing agree on that derivation.
	things, err := ListThings(conn, ListParams{Status: []Status{"observed", "planned", "active", "submitted", "done"}})
	require.NoError(t, err)
	byID := map[string]EffectiveStatus{}
	for _, th := range things {
		byID[th.ID] = th.EffectiveStatus
	}
	assert.Equal(t, EffectiveStatusDoneEligible, byID[milestone.ID])
	assert.Equal(t, EffectiveStatusAddressed, byID[evidence.ID])

	storedEvidence, err := GetThing(conn, evidence.ID)
	require.NoError(t, err)
	assert.Equal(t, StatusDone, storedEvidence.Status, "addressed evidence is stored done, not just derived")
}

func TestEffectiveStatus_MirrorsCanceled(t *testing.T) {
	_, conn := connForTest(t)

	thing, err := CreateThing(conn, CreateParams{
		Type: ThingTypeWork, Title: "abandoned", Body: NewProseLiteral("x"), Status: "canceled", Message: "no longer needed",
	})
	require.NoError(t, err)

	got, err := GetThing(conn, thing.ID)
	require.NoError(t, err)
	assert.Equal(t, EffectiveStatus("canceled"), got.EffectiveStatus)
}

// The blocked/done_eligible derivations gate on isActionable, and active is no
// longer actionable. So an active thing with an open blocker mirrors to `active`,
// not `blocked` — the accepted edge case: it is already being worked, so its
// frontier shape is moot. (A planned thing with the same blocker still derives
// `blocked`; see TestEffectiveStatus_BlockedByOpenBlocker.)
func TestEffectiveStatus_ActiveIgnoresOpenBlocker(t *testing.T) {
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
	assert.Equal(t, EffectiveStatusActive, got.EffectiveStatus)
}

// The open-child branch of the isActionable guard: an active parent with an open
// child mirrors to `active`, not `blocked` (contrast TestEffectiveStatus_OpenChildBlocksParent,
// where the planned parent derives `blocked`).
func TestEffectiveStatus_ActiveIgnoresOpenChild(t *testing.T) {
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
	assert.Equal(t, EffectiveStatusActive, got.EffectiveStatus, "active parent with an open child mirrors active, not blocked")
}

// The done_eligible branch of the isActionable guard: an active container whose
// contributors are all terminal mirrors to `active`, not `done_eligible`
// (contrast TestEffectiveStatus_ContainerDoneEligible, the planned case).
func TestEffectiveStatus_ActiveContainerNotDoneEligible(t *testing.T) {
	_, conn := connForTest(t)

	milestone := mkReady(t, conn, "milestone")
	c1 := mkReady(t, conn, "c1")
	_, _, err := CreateEdge(conn, c1.ID, milestone.ID, CreateEdgeParams{Type: "contributes_to"})
	require.NoError(t, err)

	done := Status("done")
	_, _, err = UpdateThing(conn, c1.ID, UpdateParams{Status: &done, Message: "shipped"})
	require.NoError(t, err)
	active := Status("active")
	_, _, err = UpdateThing(conn, milestone.ID, UpdateParams{Status: &active})
	require.NoError(t, err)

	got, err := GetThing(conn, milestone.ID)
	require.NoError(t, err)
	assert.Equal(t, EffectiveStatusActive, got.EffectiveStatus, "active container mirrors active, not done_eligible")
}

func TestEffectiveStatus_NotBlockedByCanceledBlocker(t *testing.T) {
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
	assert.Equal(t, EffectiveStatusReady, got.EffectiveStatus)
}

func TestEffectiveStatus_GetThingByPrefix(t *testing.T) {
	_, conn := connForTest(t)

	thing := mkReady(t, conn, "p")
	got, err := GetThingByPrefix(conn, thing.ID[:8])
	require.NoError(t, err)
	assert.Equal(t, EffectiveStatusReady, got.EffectiveStatus)
}

func TestEffectiveStatus_ListBulkManyRows(t *testing.T) {
	// Behavior smoke at scale: 100 things sharing one blocker all resolve
	// to blocked. The bulk path is a single edges query (see
	// attachEffectiveStatusBulk); this exercises the IN-list code path.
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
		if th.EffectiveStatus == EffectiveStatusBlocked {
			blockedCount++
		}
	}
	assert.Equal(t, 100, blockedCount)
}
