package db

import (
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"zombiezen.com/go/sqlite"
)

// addressedBy returns the live incoming `addresses` edges surfaced on a thing
// under the inverse name, so a test can assert the provenance edge survives an
// auto-close.
func addressedBy(t *testing.T, conn *sqlite.Conn, thingID string) []EdgeRef {
	t.Helper()
	edges, err := GetEdges(conn, thingID)
	require.NoError(t, err)
	return edges.Incoming[incomingName(EdgeTypeAddresses)]
}

// TestAutoClose_UpdateAddresserToDone covers condition 1: landing the sole
// addresser done via UpdateThing writes the evidence done, keeps the edge, homes
// the "resolved by" message, and reports the cascade on the addresser's result.
func TestAutoClose_UpdateAddresserToDone(t *testing.T) {
	_, conn := connForTest(t)

	evidence := mkEvidence(t, conn, "a complaint")
	fix := mkReady(t, conn, "the fix")
	_, _, err := CreateEdge(conn, fix.ID, evidence.ID, CreateEdgeParams{Type: "addresses"})
	require.NoError(t, err)

	done := Status("done")
	_, outcome, err := UpdateThing(conn, fix.ID, UpdateParams{Status: &done, Message: "shipped"})
	require.NoError(t, err)

	// Evidence is stored done, not merely derived-addressed.
	got, err := GetThing(conn, evidence.ID)
	require.NoError(t, err)
	assert.Equal(t, StatusDone, got.Status)

	// The addresses edge is retained for provenance.
	in := addressedBy(t, conn, evidence.ID)
	require.Len(t, in, 1)
	assert.Equal(t, fix.ID, in[0].ID)

	// A "resolved by <addresser>" status-change comment is homed on the evidence.
	comments, err := GetOwnComments(conn, evidence.ID)
	require.NoError(t, err)
	require.Len(t, comments, 1)
	assert.Equal(t, "resolved by "+fix.ID, comments[0].Body)
	assert.Equal(t, StatusDone, comments[0].ToStatus)

	// The addresser's result reports the cascade — note the reason wording differs
	// from the stored message by design.
	require.Len(t, outcome.Cascaded, 1)
	assert.Equal(t, evidence.ID, outcome.Cascaded[0].ID)
	assert.Equal(t, StatusDone, outcome.Cascaded[0].Status)
	assert.Equal(t, "addressed by "+fix.ID, outcome.Cascaded[0].Reason)
}

// TestAutoClose_LinkAlreadyDoneAddresser covers condition 2: linking an
// `addresses` edge from an already-done addresser auto-closes the evidence and
// reports the cascade on the link result.
func TestAutoClose_LinkAlreadyDoneAddresser(t *testing.T) {
	_, conn := connForTest(t)

	evidence := mkEvidence(t, conn, "a complaint")
	fix := mkReady(t, conn, "the fix")
	done := Status("done")
	_, _, err := UpdateThing(conn, fix.ID, UpdateParams{Status: &done, Message: "shipped"})
	require.NoError(t, err)

	_, cascaded, err := CreateEdge(conn, fix.ID, evidence.ID, CreateEdgeParams{Type: "addresses"})
	require.NoError(t, err)

	got, err := GetThing(conn, evidence.ID)
	require.NoError(t, err)
	assert.Equal(t, StatusDone, got.Status)

	in := addressedBy(t, conn, evidence.ID)
	require.Len(t, in, 1)
	assert.Equal(t, fix.ID, in[0].ID)

	require.Len(t, cascaded, 1)
	assert.Equal(t, evidence.ID, cascaded[0].ID)
	assert.Equal(t, "addressed by "+fix.ID, cascaded[0].Reason)
}

// TestAutoClose_HasOutcomeTargetNotClosed covers condition 3: a target with an
// outcome carries its own acceptance bar and is never auto-closed.
func TestAutoClose_HasOutcomeTargetNotClosed(t *testing.T) {
	_, conn := connForTest(t)

	work := mkReady(t, conn, "declared work") // has an outcome
	fix := mkReady(t, conn, "the fix")
	_, _, err := CreateEdge(conn, fix.ID, work.ID, CreateEdgeParams{Type: "addresses"})
	require.NoError(t, err)

	done := Status("done")
	_, outcome, err := UpdateThing(conn, fix.ID, UpdateParams{Status: &done, Message: "shipped"})
	require.NoError(t, err)

	got, err := GetThing(conn, work.ID)
	require.NoError(t, err)
	assert.Equal(t, StatusPlanned, got.Status, "has-outcome target keeps its own status")
	assert.Empty(t, outcome.Cascaded, "no cascade for a has-outcome target")
}

// TestAutoClose_CanceledPlusDoneCloses covers condition 4a: one canceled + one
// done addresser closes the evidence (canceled addressers don't count).
func TestAutoClose_CanceledPlusDoneCloses(t *testing.T) {
	_, conn := connForTest(t)

	evidence := mkEvidence(t, conn, "a complaint")
	abandoned := mkReady(t, conn, "abandoned fix")
	real := mkReady(t, conn, "real fix")
	for _, p := range []Thing{abandoned, real} {
		_, _, err := CreateEdge(conn, p.ID, evidence.ID, CreateEdgeParams{Type: "addresses"})
		require.NoError(t, err)
	}

	canceled := Status("canceled")
	_, _, err := UpdateThing(conn, abandoned.ID, UpdateParams{Status: &canceled, Message: "dropped"})
	require.NoError(t, err)
	got, err := GetThing(conn, evidence.ID)
	require.NoError(t, err)
	assert.Equal(t, StatusObserved, got.Status, "a canceled addresser alone closes nothing")

	done := Status("done")
	_, outcome, err := UpdateThing(conn, real.ID, UpdateParams{Status: &done, Message: "shipped"})
	require.NoError(t, err)
	got, err = GetThing(conn, evidence.ID)
	require.NoError(t, err)
	assert.Equal(t, StatusDone, got.Status, "the done addresser closes it; the canceled one is ignored")
	require.Len(t, outcome.Cascaded, 1)
	assert.Equal(t, "addressed by "+real.ID, outcome.Cascaded[0].Reason)
}

// TestAutoClose_EvidenceWithOpenChildNotClosed: auto-close respects the same
// completion gate a manual done transition enforces — evidence with an open
// child_of descendant is not stored done (it stays for the derived backstop),
// rather than writing a done row the manual path would reject.
func TestAutoClose_EvidenceWithOpenChildNotClosed(t *testing.T) {
	_, conn := connForTest(t)

	evidence := mkEvidence(t, conn, "a complaint")
	child := mkReady(t, conn, "open decomposition")
	_, _, err := CreateEdge(conn, child.ID, evidence.ID, CreateEdgeParams{Type: "child_of"})
	require.NoError(t, err)
	fix := mkReady(t, conn, "the fix")
	_, _, err = CreateEdge(conn, fix.ID, evidence.ID, CreateEdgeParams{Type: "addresses"})
	require.NoError(t, err)

	done := Status("done")
	_, outcome, err := UpdateThing(conn, fix.ID, UpdateParams{Status: &done, Message: "shipped"})
	require.NoError(t, err)

	got, err := GetThing(conn, evidence.ID)
	require.NoError(t, err)
	assert.Equal(t, StatusObserved, got.Status, "evidence with an open child is not auto-closed")
	assert.Empty(t, outcome.Cascaded)
}

// TestAutoClose_DonePlusOpenDoesNotClose covers condition 4b: one done + one open
// addresser does not close the evidence — closure needs all non-canceled done.
func TestAutoClose_DonePlusOpenDoesNotClose(t *testing.T) {
	_, conn := connForTest(t)

	evidence := mkEvidence(t, conn, "a complaint")
	done := mkReady(t, conn, "done fix")
	open := mkReady(t, conn, "open fix")
	for _, p := range []Thing{done, open} {
		_, _, err := CreateEdge(conn, p.ID, evidence.ID, CreateEdgeParams{Type: "addresses"})
		require.NoError(t, err)
	}

	d := Status("done")
	_, outcome, err := UpdateThing(conn, done.ID, UpdateParams{Status: &d, Message: "shipped"})
	require.NoError(t, err)

	got, err := GetThing(conn, evidence.ID)
	require.NoError(t, err)
	assert.Equal(t, StatusObserved, got.Status, "an open addresser keeps the evidence open")
	assert.Empty(t, outcome.Cascaded)
}
