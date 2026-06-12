package db

import (
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"zombiezen.com/go/sqlite"
)

// mkReady creates a planned thing with an outcome — the canonical "ready" shape
// under the status-progression model: planned (or active) with an outcome and
// no unfinished blockers. Also serves as a generic non-terminal blocker.
func mkReady(t *testing.T, conn *sqlite.Conn, title string) Thing {
	t.Helper()
	th, err := CreateThing(conn, CreateParams{
		Type: ThingTypeTask, Title: title, Body: "x", Status: "planned", Outcome: "o",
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

func TestEffectiveStatus_ActiveIsReady(t *testing.T) {
	_, conn := connForTest(t)

	thing := mkReady(t, conn, "active task")
	active := "active"
	_, err := UpdateThing(conn, thing.ID, UpdateParams{Status: &active})
	require.NoError(t, err)

	got, err := GetThing(conn, thing.ID)
	require.NoError(t, err)
	assert.Equal(t, EffectiveStatusReady, got.EffectiveStatus)
}

func TestEffectiveStatus_ObservedMirrors(t *testing.T) {
	// observed is the old `unscoped` state, now stored: a captured thing with no
	// outcome. It mirrors through (not actionable), regardless of body content —
	// emptiness no longer drives a derived state.
	_, conn := connForTest(t)

	noBody, err := CreateThing(conn, CreateParams{Type: ThingTypeTask, Title: "no body"})
	require.NoError(t, err)
	withBody, err := CreateThing(conn, CreateParams{Type: ThingTypeTask, Title: "with body", Body: "real body"})
	require.NoError(t, err)

	for _, id := range []string{noBody.ID, withBody.ID} {
		got, err := GetThing(conn, id)
		require.NoError(t, err)
		assert.Equal(t, "observed", got.EffectiveStatus)
	}
}

func TestEffectiveStatus_BlockedByOpenBlocker(t *testing.T) {
	_, conn := connForTest(t)

	blocker := mkReady(t, conn, "blocker")
	blocked := mkReady(t, conn, "blocked")

	_, err := CreateEdge(conn, blocker.ID, blocked.ID, CreateEdgeParams{Type: "blocks"})
	require.NoError(t, err)

	got, err := GetThing(conn, blocked.ID)
	require.NoError(t, err)
	assert.Equal(t, EffectiveStatusBlocked, got.EffectiveStatus)
}

func TestEffectiveStatus_NotBlockedByDoneBlocker(t *testing.T) {
	_, conn := connForTest(t)

	blocker := mkReady(t, conn, "blocker")
	blocked := mkReady(t, conn, "blocked")

	_, err := CreateEdge(conn, blocker.ID, blocked.ID, CreateEdgeParams{Type: "blocks"})
	require.NoError(t, err)

	doneStatus := "done"
	_, err = UpdateThing(conn, blocker.ID, UpdateParams{Status: &doneStatus, Message: "shipped"})
	require.NoError(t, err)

	got, err := GetThing(conn, blocked.ID)
	require.NoError(t, err)
	assert.Equal(t, EffectiveStatusReady, got.EffectiveStatus)
}

func TestEffectiveStatus_AddressesEdgeDoesNotBlock(t *testing.T) {
	_, conn := connForTest(t)

	motivation, err := CreateThing(conn, CreateParams{
		Type: ThingTypeIssue, Title: "motivation", Body: "x", Status: "planned", Outcome: "o",
	})
	require.NoError(t, err)
	plan, err := CreateThing(conn, CreateParams{
		Type: ThingTypePlan, Title: "plan", Body: "x", Status: "planned", Outcome: "o",
	})
	require.NoError(t, err)

	// Plan addresses motivation (motivation -> plan via incoming addresses).
	_, err = CreateEdge(conn, plan.ID, motivation.ID, CreateEdgeParams{Type: "addresses"})
	require.NoError(t, err)

	// Open `relates_to` and `child_of` should also not contribute.
	other := mkReady(t, conn, "other")
	_, err = CreateEdge(conn, other.ID, motivation.ID, CreateEdgeParams{Type: "relates_to"})
	require.NoError(t, err)
	child := mkReady(t, conn, "child")
	_, err = CreateEdge(conn, child.ID, motivation.ID, CreateEdgeParams{Type: "child_of"})
	require.NoError(t, err)

	got, err := GetThing(conn, motivation.ID)
	require.NoError(t, err)
	assert.NotEqual(t, EffectiveStatusBlocked, got.EffectiveStatus)
	assert.Equal(t, EffectiveStatusReady, got.EffectiveStatus)
}

func TestEffectiveStatus_MirrorsTerminalStatus(t *testing.T) {
	_, conn := connForTest(t)

	thing, err := CreateThing(conn, CreateParams{
		Type: ThingTypeTask, Title: "done thing", Body: "x", Status: "done", Message: "shipped",
	})
	require.NoError(t, err)

	got, err := GetThing(conn, thing.ID)
	require.NoError(t, err)
	assert.Equal(t, "done", got.EffectiveStatus)
}

func TestEffectiveStatus_MirrorsSubmitted(t *testing.T) {
	_, conn := connForTest(t)

	thing := mkReady(t, conn, "submitted thing")
	submitted := "submitted"
	_, err := UpdateThing(conn, thing.ID, UpdateParams{Status: &submitted})
	require.NoError(t, err)

	got, err := GetThing(conn, thing.ID)
	require.NoError(t, err)
	assert.Equal(t, "submitted", got.EffectiveStatus)
}

func TestEffectiveStatus_ListPopulates(t *testing.T) {
	_, conn := connForTest(t)

	blocker := mkReady(t, conn, "blocker")
	blocked := mkReady(t, conn, "blocked")
	_, err := CreateEdge(conn, blocker.ID, blocked.ID, CreateEdgeParams{Type: "blocks"})
	require.NoError(t, err)

	observed, err := CreateThing(conn, CreateParams{Type: ThingTypeTask, Title: "no outcome"})
	require.NoError(t, err)

	things, err := ListThings(conn, ListParams{})
	require.NoError(t, err)

	byID := map[string]string{}
	for _, th := range things {
		byID[th.ID] = th.EffectiveStatus
	}
	assert.Equal(t, EffectiveStatusReady, byID[blocker.ID])
	assert.Equal(t, EffectiveStatusBlocked, byID[blocked.ID])
	assert.Equal(t, "observed", byID[observed.ID])
}

func TestEffectiveStatus_MirrorsCanceled(t *testing.T) {
	_, conn := connForTest(t)

	thing, err := CreateThing(conn, CreateParams{
		Type: ThingTypeTask, Title: "abandoned", Body: "x", Status: "canceled", Message: "no longer needed",
	})
	require.NoError(t, err)

	got, err := GetThing(conn, thing.ID)
	require.NoError(t, err)
	assert.Equal(t, "canceled", got.EffectiveStatus)
}

func TestEffectiveStatus_ActiveBlockedByOpenBlocker(t *testing.T) {
	_, conn := connForTest(t)

	blocker := mkReady(t, conn, "blocker")
	blocked := mkReady(t, conn, "blocked")
	_, err := CreateEdge(conn, blocker.ID, blocked.ID, CreateEdgeParams{Type: "blocks"})
	require.NoError(t, err)

	active := "active"
	_, err = UpdateThing(conn, blocked.ID, UpdateParams{Status: &active})
	require.NoError(t, err)

	got, err := GetThing(conn, blocked.ID)
	require.NoError(t, err)
	assert.Equal(t, EffectiveStatusBlocked, got.EffectiveStatus)
}

func TestEffectiveStatus_NotBlockedByCanceledBlocker(t *testing.T) {
	_, conn := connForTest(t)

	blocker := mkReady(t, conn, "blocker")
	blocked := mkReady(t, conn, "blocked")
	_, err := CreateEdge(conn, blocker.ID, blocked.ID, CreateEdgeParams{Type: "blocks"})
	require.NoError(t, err)

	canceled := "canceled"
	_, err = UpdateThing(conn, blocker.ID, UpdateParams{Status: &canceled, Message: "dropped"})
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
		_, err := CreateEdge(conn, blocker.ID, thing.ID, CreateEdgeParams{Type: "blocks"})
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
