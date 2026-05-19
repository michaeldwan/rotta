package db

import (
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestEffectiveStatus_Ready(t *testing.T) {
	_, conn := connForTest(t)

	thing, err := CreateThing(conn, CreateParams{Type: ThingTypeTask, Title: "ready task", Body: "non-empty"})
	require.NoError(t, err)

	got, err := GetThing(conn, thing.ID)
	require.NoError(t, err)
	assert.Equal(t, EffectiveStatusReady, got.EffectiveStatus)
}

func TestEffectiveStatus_UnscopedEmptyBody(t *testing.T) {
	_, conn := connForTest(t)

	thing, err := CreateThing(conn, CreateParams{Type: ThingTypeTask, Title: "no body"})
	require.NoError(t, err)

	got, err := GetThing(conn, thing.ID)
	require.NoError(t, err)
	assert.Equal(t, EffectiveStatusUnscoped, got.EffectiveStatus)
}

func TestEffectiveStatus_UnscopedWhitespaceBody(t *testing.T) {
	_, conn := connForTest(t)

	thing, err := CreateThing(conn, CreateParams{Type: ThingTypeTask, Title: "whitespace", Body: "   \n\t  "})
	require.NoError(t, err)

	got, err := GetThing(conn, thing.ID)
	require.NoError(t, err)
	assert.Equal(t, EffectiveStatusUnscoped, got.EffectiveStatus)
}

func TestEffectiveStatus_BlockedByOpenBlocker(t *testing.T) {
	_, conn := connForTest(t)

	blocker, err := CreateThing(conn, CreateParams{Type: ThingTypeTask, Title: "blocker", Body: "x"})
	require.NoError(t, err)
	blocked, err := CreateThing(conn, CreateParams{Type: ThingTypeTask, Title: "blocked", Body: "x"})
	require.NoError(t, err)

	_, err = CreateEdge(conn, blocker.ID, blocked.ID, CreateEdgeParams{Type: "blocks"})
	require.NoError(t, err)

	got, err := GetThing(conn, blocked.ID)
	require.NoError(t, err)
	assert.Equal(t, EffectiveStatusBlocked, got.EffectiveStatus)
}

func TestEffectiveStatus_NotBlockedByDoneBlocker(t *testing.T) {
	_, conn := connForTest(t)

	blocker, err := CreateThing(conn, CreateParams{Type: ThingTypeTask, Title: "blocker", Body: "x"})
	require.NoError(t, err)
	blocked, err := CreateThing(conn, CreateParams{Type: ThingTypeTask, Title: "blocked", Body: "x"})
	require.NoError(t, err)

	_, err = CreateEdge(conn, blocker.ID, blocked.ID, CreateEdgeParams{Type: "blocks"})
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

	motivation, err := CreateThing(conn, CreateParams{Type: ThingTypeIssue, Title: "motivation", Body: "x"})
	require.NoError(t, err)
	plan, err := CreateThing(conn, CreateParams{Type: ThingTypePlan, Title: "plan", Body: "x"})
	require.NoError(t, err)

	// Plan addresses motivation (motivation -> plan via incoming addresses).
	_, err = CreateEdge(conn, plan.ID, motivation.ID, CreateEdgeParams{Type: "addresses"})
	require.NoError(t, err)

	// Open `relates_to` and `child_of` should also not contribute.
	other, err := CreateThing(conn, CreateParams{Type: ThingTypeTask, Title: "other", Body: "x"})
	require.NoError(t, err)
	_, err = CreateEdge(conn, other.ID, motivation.ID, CreateEdgeParams{Type: "relates_to"})
	require.NoError(t, err)
	child, err := CreateThing(conn, CreateParams{Type: ThingTypeTask, Title: "child", Body: "x"})
	require.NoError(t, err)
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

func TestEffectiveStatus_MirrorsVerified(t *testing.T) {
	_, conn := connForTest(t)

	thing, err := CreateThing(conn, CreateParams{Type: ThingTypeTask, Title: "v", Body: "x"})
	require.NoError(t, err)

	verified := "verified"
	_, err = UpdateThing(conn, thing.ID, UpdateParams{Status: &verified})
	require.NoError(t, err)

	got, err := GetThing(conn, thing.ID)
	require.NoError(t, err)
	assert.Equal(t, "verified", got.EffectiveStatus)
}

func TestEffectiveStatus_ActiveWithEmptyBody_IsReady(t *testing.T) {
	// unscoped only applies to status=open per spec. status=active with
	// empty body should be ready, not unscoped.
	_, conn := connForTest(t)

	thing, err := CreateThing(conn, CreateParams{Type: ThingTypeTask, Title: "active-empty"})
	require.NoError(t, err)

	active := "active"
	_, err = UpdateThing(conn, thing.ID, UpdateParams{Status: &active})
	require.NoError(t, err)

	got, err := GetThing(conn, thing.ID)
	require.NoError(t, err)
	assert.Equal(t, EffectiveStatusReady, got.EffectiveStatus)
}

func TestEffectiveStatus_BlockedTakesPriorityOverUnscoped(t *testing.T) {
	_, conn := connForTest(t)

	blocker, err := CreateThing(conn, CreateParams{Type: ThingTypeTask, Title: "blocker", Body: "x"})
	require.NoError(t, err)
	blocked, err := CreateThing(conn, CreateParams{Type: ThingTypeTask, Title: "empty body, blocked"})
	require.NoError(t, err)

	_, err = CreateEdge(conn, blocker.ID, blocked.ID, CreateEdgeParams{Type: "blocks"})
	require.NoError(t, err)

	got, err := GetThing(conn, blocked.ID)
	require.NoError(t, err)
	assert.Equal(t, EffectiveStatusBlocked, got.EffectiveStatus)
}

func TestEffectiveStatus_ListPopulates(t *testing.T) {
	_, conn := connForTest(t)

	blocker, err := CreateThing(conn, CreateParams{Type: ThingTypeTask, Title: "blocker", Body: "x"})
	require.NoError(t, err)
	blocked, err := CreateThing(conn, CreateParams{Type: ThingTypeTask, Title: "blocked", Body: "x"})
	require.NoError(t, err)
	_, err = CreateEdge(conn, blocker.ID, blocked.ID, CreateEdgeParams{Type: "blocks"})
	require.NoError(t, err)

	unscoped, err := CreateThing(conn, CreateParams{Type: ThingTypeTask, Title: "no body"})
	require.NoError(t, err)

	things, err := ListThings(conn, ListParams{})
	require.NoError(t, err)

	byID := map[string]string{}
	for _, th := range things {
		byID[th.ID] = th.EffectiveStatus
	}
	assert.Equal(t, EffectiveStatusReady, byID[blocker.ID])
	assert.Equal(t, EffectiveStatusBlocked, byID[blocked.ID])
	assert.Equal(t, EffectiveStatusUnscoped, byID[unscoped.ID])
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

	blocker, err := CreateThing(conn, CreateParams{Type: ThingTypeTask, Title: "blocker", Body: "x"})
	require.NoError(t, err)
	blocked, err := CreateThing(conn, CreateParams{Type: ThingTypeTask, Title: "blocked", Body: "x"})
	require.NoError(t, err)
	_, err = CreateEdge(conn, blocker.ID, blocked.ID, CreateEdgeParams{Type: "blocks"})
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

	blocker, err := CreateThing(conn, CreateParams{Type: ThingTypeTask, Title: "blocker", Body: "x"})
	require.NoError(t, err)
	blocked, err := CreateThing(conn, CreateParams{Type: ThingTypeTask, Title: "blocked", Body: "x"})
	require.NoError(t, err)
	_, err = CreateEdge(conn, blocker.ID, blocked.ID, CreateEdgeParams{Type: "blocks"})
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

	thing, err := CreateThing(conn, CreateParams{Type: ThingTypeTask, Title: "p", Body: "x"})
	require.NoError(t, err)

	got, err := GetThingByPrefix(conn, thing.ID[:8])
	require.NoError(t, err)
	assert.Equal(t, EffectiveStatusReady, got.EffectiveStatus)
}

func TestEffectiveStatus_ListBulkManyRows(t *testing.T) {
	// Behavior smoke at scale: 100 things sharing one blocker all resolve
	// to blocked. The bulk path is a single edges query (see
	// attachEffectiveStatusBulk); this exercises the IN-list code path.
	_, conn := connForTest(t)

	blocker, err := CreateThing(conn, CreateParams{Type: ThingTypeTask, Title: "blocker", Body: "x"})
	require.NoError(t, err)

	for range 100 {
		thing, err := CreateThing(conn, CreateParams{Type: ThingTypeTask, Title: "blocked", Body: "x"})
		require.NoError(t, err)
		_, err = CreateEdge(conn, blocker.ID, thing.ID, CreateEdgeParams{Type: "blocks"})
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
