package db

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"zombiezen.com/go/sqlite"
)

func TestSetClaimReturnsAndGetFinds(t *testing.T) {
	_, conn := connForTest(t)
	thing := mkReady(t, conn, "claim me")

	claim, err := SetClaim(conn, thing.ID)
	require.NoError(t, err)
	assert.Equal(t, thing.ID, claim.ThingID)
	assert.NotEmpty(t, claim.ClaimedAt, "the returned claim carries its stamp")

	got, ok, err := GetClaim(conn, thing.ID)
	require.NoError(t, err)
	require.True(t, ok, "a set claim is found")
	assert.Equal(t, claim, got, "GetClaim returns the same row SetClaim wrote")
}

func TestSetClaimUpsertsLastClaimerWins(t *testing.T) {
	_, conn := connForTest(t)
	thing := mkReady(t, conn, "reclaim me")

	first, err := SetClaim(conn, thing.ID)
	require.NoError(t, err)
	second, err := SetClaim(conn, thing.ID)
	require.NoError(t, err)

	// One row per thing_id (PK); the re-claim overwrites rather than erroring.
	assert.Equal(t, thing.ID, second.ThingID)
	got, ok, err := GetClaim(conn, thing.ID)
	require.NoError(t, err)
	require.True(t, ok)
	assert.GreaterOrEqual(t, got.ClaimedAt, first.ClaimedAt, "the later claim's stamp is not older")
}

func TestClearClaimRemovesAndIsIdempotent(t *testing.T) {
	_, conn := connForTest(t)
	thing := mkReady(t, conn, "release me")

	_, err := SetClaim(conn, thing.ID)
	require.NoError(t, err)
	require.NoError(t, ClearClaim(conn, thing.ID))

	_, ok, err := GetClaim(conn, thing.ID)
	require.NoError(t, err)
	assert.False(t, ok, "a cleared claim is gone")

	// Clearing an unclaimed thing is a no-op, not an error.
	require.NoError(t, ClearClaim(conn, thing.ID))
}

// A claim is runtime state on a separate table — it must not touch the thing's
// own row, so claiming and releasing never look like an edit.
func TestClaimDoesNotBumpUpdatedAt(t *testing.T) {
	_, conn := connForTest(t)
	thing := mkReady(t, conn, "untouched")

	before, err := GetThing(conn, thing.ID)
	require.NoError(t, err)

	_, err = SetClaim(conn, thing.ID)
	require.NoError(t, err)
	afterClaim, err := GetThing(conn, thing.ID)
	require.NoError(t, err)
	assert.Equal(t, before.UpdatedAt, afterClaim.UpdatedAt, "claiming leaves updated_at unchanged")
	assert.Equal(t, before.UpdatedBy, afterClaim.UpdatedBy, "claiming leaves updated_by unchanged")

	require.NoError(t, ClearClaim(conn, thing.ID))
	afterRelease, err := GetThing(conn, thing.ID)
	require.NoError(t, err)
	assert.Equal(t, before.UpdatedAt, afterRelease.UpdatedAt, "releasing leaves updated_at unchanged")
	assert.Equal(t, before.UpdatedBy, afterRelease.UpdatedBy, "releasing leaves updated_by unchanged")
}

// A live claim on an otherwise-ready thing does not change its frontier value
// — claimed rides alongside frontier as a separate signal, not inside it.
// Clearing the claim drops the signal; frontier is untouched either way.
func TestFrontier_ClaimIsSignalNotFrontierValue(t *testing.T) {
	_, conn := connForTest(t)
	thing := mkReady(t, conn, "in flight")

	_, err := SetClaim(conn, thing.ID)
	require.NoError(t, err)
	got, err := GetThing(conn, thing.ID)
	require.NoError(t, err)
	assert.Equal(t, FrontierReady, got.Frontier, "a claimed ready thing still reads ready")
	assert.True(t, got.Claimed, "the claimed signal is set")

	require.NoError(t, ClearClaim(conn, thing.ID))
	got, err = GetThing(conn, thing.ID)
	require.NoError(t, err)
	assert.Equal(t, FrontierReady, got.Frontier, "frontier is unchanged by releasing")
	assert.False(t, got.Claimed, "the claimed signal clears")
}

// A claim is not an unblock: an open blocker still reads blocked regardless
// of a live claim, so it can't be picked up on the strength of a claim alone.
// The claimed signal is set independently.
func TestFrontier_ClaimedBlockedByOpenBlockerReadsBlocked(t *testing.T) {
	_, conn := connForTest(t)
	blocker := mkReady(t, conn, "blocker")
	blocked := mkReady(t, conn, "blocked")
	_, err := CreateEdge(conn, blocker.ID, blocked.ID, CreateEdgeParams{Type: "blocks"})
	require.NoError(t, err)

	_, err = SetClaim(conn, blocked.ID)
	require.NoError(t, err)

	got, err := GetThing(conn, blocked.ID)
	require.NoError(t, err)
	assert.Equal(t, FrontierBlocked, got.Frontier, "a claim does not unblock it")
	assert.True(t, got.Claimed, "the claimed signal is still set")
}

// A claimed container still reads reviewable: claiming no longer overrides
// the frontier value, it only adds the claimed signal on top — a human still
// sees it as reviewable, plus in-flight.
func TestFrontier_ClaimedContainerStaysReviewable(t *testing.T) {
	_, conn := connForTest(t)
	milestone := mkReady(t, conn, "milestone")
	milestone = stampFirstGoalAchieved(t, conn, milestone)
	child := mkReady(t, conn, "child")
	_, err := CreateEdge(conn, child.ID, milestone.ID, CreateEdgeParams{Type: "child_of"})
	require.NoError(t, err)
	child = stampFirstGoalAchieved(t, conn, child)
	done := Status("done")
	_, _, err = UpdateThing(conn, child.ID, UpdateParams{Status: &done, Message: "shipped"})
	require.NoError(t, err)
	milestone = stampFirstGoalAchieved(t, conn, milestone)

	// With every own goal achieved and the child terminal, milestone reads
	// reviewable; a live claim leaves that frontier value untouched and only
	// sets the claimed signal.
	_, err = SetClaim(conn, milestone.ID)
	require.NoError(t, err)
	got, err := GetThing(conn, milestone.ID)
	require.NoError(t, err)
	assert.Equal(t, FrontierReviewable, got.Frontier, "a claimed container still reads reviewable")
	assert.True(t, got.Claimed, "the claimed signal is set")
}

// A claimed thing drops out of the ready frontier; clearing the claim returns it.
func TestReadyExcludesClaimed(t *testing.T) {
	_, conn := connForTest(t)
	thing := mkReady(t, conn, "picked up")
	require.Contains(t, readyIDs(t, conn), thing.ID, "unclaimed, it is ready")

	_, err := SetClaim(conn, thing.ID)
	require.NoError(t, err)
	assert.NotContains(t, readyIDs(t, conn), thing.ID, "claimed, it drops out of ready")

	require.NoError(t, ClearClaim(conn, thing.ID))
	assert.Contains(t, readyIDs(t, conn), thing.ID, "released, it returns to ready")
}

// Admission rejects only when a live claim is held by a different session — the
// one-holder invariant that keeps two agents from converging on the same leaf.
// It is not a lifecycle gate: nothing here checks blocked/ready state.
func TestSetClaimRejectsHeldByAnotherSession(t *testing.T) {
	_, conn := connForTest(t)
	thing := mkReady(t, conn, "contested")

	require.NoError(t, Exec(conn,
		"INSERT INTO claims (thing_id, holder, session, claimed_at) VALUES (?, ?, ?, ?)",
		thing.ID, "other-session", "other-session", time.Now().UnixMilli()))

	_, err := SetClaim(conn, thing.ID)
	require.Error(t, err)
	var held *ClaimHeldError
	require.ErrorAs(t, err, &held, "held-by-another rejects with ClaimHeldError")
	assert.Equal(t, thing.ID, held.ThingID)
	assert.Equal(t, "other-session", held.Session)

	// The rejected admission left the other session's claim untouched.
	got, ok, err := GetClaim(conn, thing.ID)
	require.NoError(t, err)
	require.True(t, ok)
	assert.Equal(t, "other-session", got.Session)
}

// raceClaimAttempts is how many times TestSetClaimConcurrentDistinctSessionsOneWinner
// re-runs its race. One race is not enough to pin the gate: two goroutines asked
// to collide only actually overlap most of the time, so a single attempt catches a
// deferred-BEGIN regression roughly three runs in four — real detection, but a
// coin-flip away from letting one land. Repeating puts a miss out of reach.
// Attempts are cheap: all 20 run in about 0.2s over an already-open pool.
const raceClaimAttempts = 20

// Two sessions racing for the same thing: exactly one wins, the loser gets
// ClaimHeldError naming the winner. Nothing about that is free — it holds only
// because WithTx opens an IMMEDIATE transaction (helpers.go), so BEGIN IMMEDIATE
// takes the write lock before SetClaim's read and the read-then-upsert cannot
// interleave. This test is what pins it: with a deferred BEGIN instead, both
// racers read "unclaimed" and the loser's upgrade to a write dies with
// "database is locked" (SQLITE_BUSY) rather than a clean ClaimHeldError.
//
// The sessions are passed rather than set in the environment because
// provenance.CurrentSession() reads process-global env, which two goroutines
// cannot carry distinct values through; setClaimAs is the seam.
func TestSetClaimConcurrentDistinctSessionsOneWinner(t *testing.T) {
	db, conn := connForTest(t)
	for attempt := range raceClaimAttempts {
		thing := mkReady(t, conn, fmt.Sprintf("contended %d", attempt))
		winner, held := raceForClaim(t, db, thing.ID)

		require.NotNilf(t, held, "attempt %d: the loser must be rejected, not admitted alongside the winner", attempt)
		assert.Equal(t, thing.ID, held.ThingID)
		assert.Equalf(t, winner, held.Session, "attempt %d: the rejection names the session that won", attempt)

		// The store agrees with what the winner was told.
		stored, ok, err := GetClaim(conn, thing.ID)
		require.NoError(t, err)
		require.True(t, ok)
		assert.Equalf(t, winner, stored.Session, "attempt %d: the winner's claim is the one that survives", attempt)
	}
}

// raceForClaim drives two distinct sessions at thingID's claim simultaneously and
// returns the session that won plus the error the loser got. It fails the test
// unless exactly one won and the other was refused with ClaimHeldError.
func raceForClaim(t *testing.T, db *DB, thingID string) (winner string, held *ClaimHeldError) {
	t.Helper()
	type result struct {
		session string
		err     error
	}
	results := make(chan result, 2)

	// Two phases, because the overlap has to be real. Acquiring a pool connection
	// is the slow part, so each racer takes its connection first and only then
	// waits on the gate — by the time the gate opens, the only thing left for
	// either to do is the claim itself. (Releasing them with a WaitGroup the main
	// goroutine immediately Done()s doesn't work: it falls through before either
	// racer reaches Wait, and they mostly run in sequence.)
	var holding sync.WaitGroup
	holding.Add(2)
	gate := make(chan struct{})
	for _, session := range []string{"sess-a", "sess-b"} {
		go func() {
			racer, err := db.Conn(context.Background())
			if err != nil {
				holding.Done()
				results <- result{session, err}
				return
			}
			defer db.Put(racer)
			holding.Done()
			<-gate
			_, err = setClaimAs(racer, thingID, session)
			results <- result{session, err}
		}()
	}
	holding.Wait()
	close(gate)

	var winners []string
	for range 2 {
		got := <-results
		if got.err == nil {
			winners = append(winners, got.session)
			continue
		}
		require.ErrorAsf(t, got.err, &held, "the loser is rejected as held-by-another, not %v", got.err)
	}
	require.Len(t, winners, 1, "exactly one session wins the race")
	return winners[0], held
}

// A re-claim by the session that already holds the claim is idempotent, not a
// held-by-another rejection.
func TestSetClaimReclaimBySameSessionIsIdempotent(t *testing.T) {
	_, conn := connForTest(t)
	thing := mkReady(t, conn, "mine twice")

	first, err := SetClaim(conn, thing.ID)
	require.NoError(t, err)
	second, err := SetClaim(conn, thing.ID)
	require.NoError(t, err, "re-claiming a claim the same session already holds succeeds")
	assert.Equal(t, first.Session, second.Session)
}

// A claim is a coordination lease, not a mutex on lifecycle state — claiming a
// blocked thing is legitimate (e.g. to drive its closure).
func TestSetClaimAllowsBlockedThing(t *testing.T) {
	_, conn := connForTest(t)
	blocker := mkReady(t, conn, "blocker")
	blocked := mkReady(t, conn, "blocked target")
	_, err := CreateEdge(conn, blocker.ID, blocked.ID, CreateEdgeParams{Type: "blocks"})
	require.NoError(t, err)

	got, err := GetThing(conn, blocked.ID)
	require.NoError(t, err)
	require.Equal(t, FrontierBlocked, got.Frontier, "precondition: the target is blocked")

	_, err = SetClaim(conn, blocked.ID)
	assert.NoError(t, err, "claiming a blocked thing is not gated on lifecycle state")
}

// A terminal (done/canceled) thing has nothing left to work — claiming it is
// rejected, for either terminal status.
func TestSetClaimRejectsTerminalThing(t *testing.T) {
	for _, terminal := range []Status{"done", "canceled"} {
		t.Run(string(terminal), func(t *testing.T) {
			_, conn := connForTest(t)
			thing := mkReady(t, conn, "finished")
			if terminal == StatusDone {
				thing = stampFirstGoalAchieved(t, conn, thing)
			}
			status := terminal
			_, _, err := UpdateThing(conn, thing.ID, UpdateParams{Status: &status, Message: "closed"})
			require.NoError(t, err)

			_, err = SetClaim(conn, thing.ID)
			require.Error(t, err)
			var verr *ValidationError
			assert.ErrorAs(t, err, &verr, "claiming a terminal thing is rejected")
		})
	}
}

// Closing a thing directly drops its claim, for either terminal status: a claim
// never outlives the work.
func TestUpdateToTerminalClearsClaim(t *testing.T) {
	for _, terminal := range []Status{StatusDone, StatusCanceled} {
		t.Run(string(terminal), func(t *testing.T) {
			_, conn := connForTest(t)
			thing := mkReady(t, conn, "finishing")
			_, err := SetClaim(conn, thing.ID)
			require.NoError(t, err)

			setStatus(t, conn, thing.ID, terminal)

			got, err := GetThing(conn, thing.ID)
			require.NoError(t, err)
			assert.False(t, got.Claimed, "a closed thing reports no holder")
			_, ok, err := GetClaim(conn, thing.ID)
			require.NoError(t, err)
			assert.False(t, ok, "the claim row is gone")
		})
	}
}

// Reopening a closed thing does not resurrect the lease the close dropped: it
// reads unclaimed and actionable again. Closing it requires its goal be
// achieved (done requires an achieved goal), so the reopened thing
// carries that same achieved goal untouched — it reads reviewable, not ready,
// which is the correct frontier for a goal that was already verified done.
func TestReopenAfterCloseLeavesNoClaim(t *testing.T) {
	_, conn := connForTest(t)
	thing := mkReady(t, conn, "reopen me")
	_, err := SetClaim(conn, thing.ID)
	require.NoError(t, err)

	setStatus(t, conn, thing.ID, StatusDone)
	setStatus(t, conn, thing.ID, StatusOpen)

	got, err := GetThing(conn, thing.ID)
	require.NoError(t, err)
	assert.False(t, got.Claimed, "reopening resurrects no lease")
	assert.Equal(t, FrontierReviewable, got.Frontier, "the reopened thing keeps its achieved goal, so it reads reviewable, not ready")

	// The dead lease is gone, so a fresh claim is admitted rather than rejected
	// as held by a session that no longer exists.
	_, err = SetClaim(conn, thing.ID)
	assert.NoError(t, err, "the reopened thing is claimable again")
}

// The cancel cascade closes descendants directly rather than recursing through
// UpdateThing, so it clears their claims on its own.
func TestCancelCascadeClearsDescendantClaims(t *testing.T) {
	_, conn := connForTest(t)
	parent := mkReady(t, conn, "parent")
	child := mkReady(t, conn, "child")
	_, err := CreateEdge(conn, child.ID, parent.ID, CreateEdgeParams{Type: "child_of"})
	require.NoError(t, err)
	_, err = SetClaim(conn, child.ID)
	require.NoError(t, err)

	canceled := StatusCanceled
	_, outcome, err := UpdateThing(conn, parent.ID, UpdateParams{Status: &canceled, Message: "dropped"})
	require.NoError(t, err)
	require.Len(t, outcome.CascadedDescendants, 1, "precondition: the child was cascaded")

	got, err := GetThing(conn, child.ID)
	require.NoError(t, err)
	assert.False(t, got.Claimed, "a cascade-canceled descendant reports no holder")
}

// Deleting a thing clears its claim: the FK cascade is inert on a soft-delete, so
// tombstoneOwnedRows removes the claim explicitly, leaving no dangling row.
func TestDeleteClearsClaim(t *testing.T) {
	_, conn := connForTest(t)
	thing := mkReady(t, conn, "delete me")
	_, err := SetClaim(conn, thing.ID)
	require.NoError(t, err)

	_, _, err = DeleteThing(conn, thing.ID)
	require.NoError(t, err)

	_, ok, err := GetClaim(conn, thing.ID)
	require.NoError(t, err)
	assert.False(t, ok, "a deleted thing leaves no claim behind")
}

// storedHolder reads thingID's claim holder straight from the table: no read
// API returns it, by design.
func storedHolder(t *testing.T, conn *sqlite.Conn, thingID string) string {
	t.Helper()
	var holder string
	require.NoError(t, QueryRow(conn, "SELECT holder FROM claims WHERE thing_id = ?",
		func(stmt *sqlite.Stmt) error { holder = stmt.ColumnText(0); return nil },
		thingID))
	return holder
}

// The CLI's claim is held by its session and records the claiming actor.
func TestSetClaimHeldBySessionRecordsActor(t *testing.T) {
	t.Setenv("THINGS_SESSION", "sess-cli")
	t.Setenv("THINGS_ACTOR", "cli-actor")
	_, conn := connForTest(t)
	thing := mkReady(t, conn, "cli claim")

	claim, err := SetClaim(conn, thing.ID)
	require.NoError(t, err)
	assert.Equal(t, "sess-cli", claim.Session)
	assert.Equal(t, "cli-actor", claim.ClaimedBy)
	assert.Empty(t, claim.Token, "a session claim has no token")
	assert.Equal(t, "sess-cli", storedHolder(t, conn, thing.ID), "the session is the holder")
}

// Claiming with no token mints one: it is returned to the caller, becomes the
// holder, and the claim records the claiming agent but no session.
func TestSetClaimByTokenMintsToken(t *testing.T) {
	_, conn := connForTest(t)
	thing := mkReady(t, conn, "mcp claim")

	claim, err := SetClaimByToken(conn, thing.ID, "", "claude-code/2.1.284")
	require.NoError(t, err)
	assert.True(t, strings.HasPrefix(claim.Token, "claim_"), "a minted token: %q", claim.Token)
	assert.NoError(t, validateClaimToken(claim.Token), "a minted token validates")
	assert.Equal(t, "claude-code/2.1.284", claim.ClaimedBy)
	assert.Empty(t, claim.Session, "a token claim records no session")
	assert.Equal(t, claim.Token, storedHolder(t, conn, thing.ID), "the token is the holder")

	got, err := GetThing(conn, thing.ID)
	require.NoError(t, err)
	assert.True(t, got.Claimed, "a token claim sets the claimed signal")
	assert.NotContains(t, readyIDs(t, conn), thing.ID, "and drops the thing out of ready")

	other, err := SetClaimByToken(conn, mkReady(t, conn, "another").ID, "", "claude-code/2.1.284")
	require.NoError(t, err)
	assert.NotEqual(t, claim.Token, other.Token, "each mint is a fresh token")
}

// Re-claiming with the token that holds the claim is idempotent.
func TestSetClaimByTokenReclaimWithTokenIsIdempotent(t *testing.T) {
	_, conn := connForTest(t)
	thing := mkReady(t, conn, "mine twice")

	first, err := SetClaimByToken(conn, thing.ID, "", "agent")
	require.NoError(t, err)
	second, err := SetClaimByToken(conn, thing.ID, first.Token, "agent")
	require.NoError(t, err, "re-claiming with the holding token succeeds")
	assert.Equal(t, first.Token, second.Token, "the re-claim returns the same token")
	assert.Equal(t, first.Token, storedHolder(t, conn, thing.ID), "the holder is unchanged")
}

// A token-held claim refuses everyone else: a caller with no token (who would
// mint a fresh one), a caller with a different token, and a CLI session. The
// refusal names the claiming agent and never the token.
func TestSetClaimByTokenRefusesOtherHolders(t *testing.T) {
	t.Setenv("THINGS_SESSION", "sess-cli")
	_, conn := connForTest(t)
	thing := mkReady(t, conn, "contested")

	held, err := SetClaimByToken(conn, thing.ID, "", "holding-agent")
	require.NoError(t, err)

	cases := map[string]func() error{
		"no token": func() error {
			_, err := SetClaimByToken(conn, thing.ID, "", "other-agent")
			return err
		},
		"another token": func() error {
			_, err := SetClaimByToken(conn, thing.ID, NewClaimToken(), "other-agent")
			return err
		},
		"a CLI session": func() error {
			_, err := SetClaim(conn, thing.ID)
			return err
		},
	}
	for name, claim := range cases {
		t.Run(name, func(t *testing.T) {
			err := claim()
			var heldErr *ClaimHeldError
			require.ErrorAs(t, err, &heldErr, "refused as held by another")
			assert.Equal(t, "holding-agent", heldErr.ClaimedBy, "the refusal names the claiming agent")
			assert.Empty(t, heldErr.Session, "a token claim has no session to name")
			assert.NotContains(t, err.Error(), held.Token, "the refusal never reveals the token")
			assert.NotContains(t, heldErr.ErrorDetail(), "holder", "the detail carries no holder for a token claim")
			assert.Equal(t, held.Token, storedHolder(t, conn, thing.ID), "the claim is untouched")
		})
	}
}

// A session-held claim refuses a token caller too: holders of the two kinds
// never compare equal.
func TestSetClaimByTokenRefusedBySessionClaim(t *testing.T) {
	t.Setenv("THINGS_SESSION", "sess-cli")
	t.Setenv("THINGS_ACTOR", "cli-actor")
	_, conn := connForTest(t)
	thing := mkReady(t, conn, "cli first")
	_, err := SetClaim(conn, thing.ID)
	require.NoError(t, err)

	_, err = SetClaimByToken(conn, thing.ID, "", "mcp-agent")
	var held *ClaimHeldError
	require.ErrorAs(t, err, &held)
	assert.Equal(t, "sess-cli", held.Session)
	assert.Equal(t, "cli-actor", held.ClaimedBy)
	assert.Equal(t, "sess-cli", held.ErrorDetail()["holder"], "a session holder reads in the detail as before")
}

// A presented token must be one a claim could have minted; anything else is
// refused rather than adopted as a holder.
func TestSetClaimByTokenRejectsMalformedToken(t *testing.T) {
	_, conn := connForTest(t)
	thing := mkReady(t, conn, "bad token")

	for _, token := range []string{"none", thing.ID, "claim_", "claim_" + strings.Repeat("u", 26), NewClaimToken() + "x"} {
		_, err := SetClaimByToken(conn, thing.ID, token, "agent")
		var verr *ValidationError
		require.ErrorAsf(t, err, &verr, "token %q is refused", token)
		assert.Equal(t, "token", verr.Field)
	}
	_, ok, err := GetClaim(conn, thing.ID)
	require.NoError(t, err)
	assert.False(t, ok, "no refused token left a claim")
}

// A token is a holder the way a session is: presenting it claims an unclaimed
// thing too, so one caller can hold several things with one token.
func TestSetClaimByTokenHoldsSeveralThings(t *testing.T) {
	_, conn := connForTest(t)
	first := mkReady(t, conn, "first")
	second := mkReady(t, conn, "second")

	claim, err := SetClaimByToken(conn, first.ID, "", "agent")
	require.NoError(t, err)
	_, err = SetClaimByToken(conn, second.ID, claim.Token, "agent")
	require.NoError(t, err)
	assert.Equal(t, claim.Token, storedHolder(t, conn, second.ID))
}

// Release by token drops the claim the token holds, and is a no-op on an
// unclaimed thing.
func TestClearClaimByTokenReleasesOwnClaim(t *testing.T) {
	_, conn := connForTest(t)
	thing := mkReady(t, conn, "release me")
	claim, err := SetClaimByToken(conn, thing.ID, "", "agent")
	require.NoError(t, err)

	require.NoError(t, ClearClaimByToken(conn, thing.ID, claim.Token))
	_, ok, err := GetClaim(conn, thing.ID)
	require.NoError(t, err)
	assert.False(t, ok, "the token's claim is gone")

	require.NoError(t, ClearClaimByToken(conn, thing.ID, claim.Token), "releasing an unclaimed thing is a no-op")
}

// Release by token refuses a claim the token doesn't hold, so a stale token
// can't drop a claim someone else has since taken.
func TestClearClaimByTokenRefusesOtherHolder(t *testing.T) {
	t.Setenv("THINGS_SESSION", "sess-cli")
	_, conn := connForTest(t)
	byToken := mkReady(t, conn, "held by a token")
	bySession := mkReady(t, conn, "held by a session")
	held, err := SetClaimByToken(conn, byToken.ID, "", "holding-agent")
	require.NoError(t, err)
	_, err = SetClaim(conn, bySession.ID)
	require.NoError(t, err)

	stale := NewClaimToken()
	for _, thingID := range []string{byToken.ID, bySession.ID} {
		err := ClearClaimByToken(conn, thingID, stale)
		var heldErr *ClaimHeldError
		require.ErrorAs(t, err, &heldErr)
		_, ok, err := GetClaim(conn, thingID)
		require.NoError(t, err)
		assert.True(t, ok, "the claim survives a release by the wrong token")
	}
	assert.Equal(t, held.Token, storedHolder(t, conn, byToken.ID))

	var verr *ValidationError
	assert.ErrorAs(t, ClearClaimByToken(conn, byToken.ID, "none"), &verr, "a malformed token is refused")
}

// Release by id alone drops a token-held claim, which is how a caller that lost
// its token recovers.
func TestClearClaimDropsTokenClaim(t *testing.T) {
	_, conn := connForTest(t)
	thing := mkReady(t, conn, "lost token")
	_, err := SetClaimByToken(conn, thing.ID, "", "agent")
	require.NoError(t, err)

	require.NoError(t, ClearClaim(conn, thing.ID))
	_, ok, err := GetClaim(conn, thing.ID)
	require.NoError(t, err)
	assert.False(t, ok)

	_, err = SetClaimByToken(conn, thing.ID, "", "another agent")
	assert.NoError(t, err, "the released thing is claimable by anyone")
}

// Closing a token-claimed thing clears the claim in the same transaction, as it
// does a session claim, for either terminal status; delete does too.
func TestTerminalAndDeleteClearTokenClaim(t *testing.T) {
	for _, terminal := range []Status{StatusDone, StatusCanceled} {
		t.Run(string(terminal), func(t *testing.T) {
			_, conn := connForTest(t)
			thing := mkReady(t, conn, "finishing")
			claim, err := SetClaimByToken(conn, thing.ID, "", "agent")
			require.NoError(t, err)

			setStatus(t, conn, thing.ID, terminal)

			_, ok, err := GetClaim(conn, thing.ID)
			require.NoError(t, err)
			assert.False(t, ok, "closing drops the token claim")
			_, err = SetClaimByToken(conn, thing.ID, claim.Token, "agent")
			var verr *ValidationError
			assert.ErrorAs(t, err, &verr, "the closed thing can't be re-claimed, even with the token")
		})
	}
	t.Run("delete", func(t *testing.T) {
		_, conn := connForTest(t)
		thing := mkReady(t, conn, "delete me")
		_, err := SetClaimByToken(conn, thing.ID, "", "agent")
		require.NoError(t, err)

		_, _, err = DeleteThing(conn, thing.ID)
		require.NoError(t, err)
		_, ok, err := GetClaim(conn, thing.ID)
		require.NoError(t, err)
		assert.False(t, ok, "deleting drops the token claim")
	})
}

// Reads never return the token: GetClaim and the hydrated thing omit it.
func TestTokenClaimReadsOmitToken(t *testing.T) {
	_, conn := connForTest(t)
	thing := mkReady(t, conn, "secret holder")
	claim, err := SetClaimByToken(conn, thing.ID, "", "agent")
	require.NoError(t, err)

	got, ok, err := GetClaim(conn, thing.ID)
	require.NoError(t, err)
	require.True(t, ok)
	assert.Empty(t, got.Token)
	assert.Equal(t, "agent", got.ClaimedBy)

	hydrated, err := GetThing(conn, thing.ID)
	require.NoError(t, err)
	raw, err := json.Marshal(hydrated)
	require.NoError(t, err)
	assert.NotContains(t, string(raw), claim.Token)
}
