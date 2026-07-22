package db

import (
	"context"
	"path/filepath"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

const migration041 = "041_committed_subtree_staleness.sql"

// TestMigration041PreservesAchievementsAndTracksLaterChanges starts with two
// achieved plans at schema 040: one genuinely fresh, one whose task update ties
// the achievement timestamp. Applying 041 preserves the first, treats the tie as
// stale, installs a non-recursive goal read path, and makes later changes advance
// a version that can't fall back when status does.
func TestMigration041PreservesAchievementsAndTracksLaterChanges(t *testing.T) {
	ctx := context.Background()
	path := filepath.Join(t.TempDir(), "test.db")

	pool := openBefore(t, path, migration041)
	conn, err := pool.Get(ctx)
	require.NoError(t, err)

	const (
		planID        = "t042plan"
		taskID        = "t042task"
		observationID = "t042observation"
		goalID        = "g042goal"
		stampID       = "s042stamp"
		stalePlanID   = "t042staleplan"
		staleTaskID   = "t042staletask"
		staleGoalID   = "g042stalegoal"
		staleStampID  = "s042stalestamp"
	)
	digest := ContentDigest("ship it", "run the check")
	require.NoError(t, Exec(conn, `INSERT INTO things
		(id, title, status, type, created_at, updated_at, updated_by)
		VALUES
		(?, 'reviewable plan', 'open', 'plan', 1000, 1000, 'seeder'),
		(?, 'closed task', 'done', 'task', 1100, 1100, 'seeder'),
		(?, 'open note', 'open', 'observation', 1200, 1200, 'seeder')`,
		planID,
		taskID,
		observationID,
	))
	require.NoError(t, Exec(conn, `INSERT INTO goals
		(id, thing_id, outcome, verification, position, content_digest, created_at, updated_at, updated_by)
		VALUES (?, ?, 'ship it', 'run the check', 1, ?, 1000, 1000, 'seeder')`,
		goalID,
		planID,
		digest,
	))
	require.NoError(t, Exec(conn, `INSERT INTO stamps
		(id, goal_id, verdict, bound_digest, write_order, created_at)
		VALUES (?, ?, 'achieved', ?, 1, 1300)`,
		stampID,
		goalID,
		digest,
	))
	require.NoError(t, Exec(conn, `INSERT INTO edges
		(source_id, target_id, type, created_at, updated_at, updated_by)
		VALUES
		(?, ?, 'child_of', 1200, 1200, 'seeder'),
		(?, ?, 'child_of', 1200, 1200, 'seeder')`,
		taskID,
		planID,
		observationID,
		planID,
	))

	// This second plan is the ambiguous schema-040 snapshot: its task update and
	// achievement share a timestamp, while content-only staleness reads the plan
	// reviewable. Migration 041 can't recover their order, so it must
	// conservatively stale the achievement.
	require.NoError(t, Exec(conn, `INSERT INTO things
		(id, title, status, type, created_at, updated_at, updated_by)
		VALUES
		(?, 'historically stale plan', 'open', 'plan', 1000, 1000, 'seeder'),
		(?, 'task changed after achievement', 'done', 'task', 1100, 1300, 'seeder')`,
		stalePlanID,
		staleTaskID,
	))
	require.NoError(t, Exec(conn, `INSERT INTO goals
		(id, thing_id, outcome, verification, position, content_digest, created_at, updated_at, updated_by)
		VALUES (?, ?, 'ship it', 'run the check', 1, ?, 1000, 1000, 'seeder')`,
		staleGoalID,
		stalePlanID,
		digest,
	))
	require.NoError(t, Exec(conn, `INSERT INTO stamps
		(id, goal_id, verdict, bound_digest, write_order, created_at)
		VALUES (?, ?, 'achieved', ?, 2, 1300)`,
		staleStampID,
		staleGoalID,
		digest,
	))
	require.NoError(t, Exec(conn, `INSERT INTO edges
		(source_id, target_id, type, created_at, updated_at, updated_by)
		VALUES (?, ?, 'child_of', 1100, 1100, 'seeder')`,
		staleTaskID,
		stalePlanID,
	))

	require.Equal(t, string(FrontierBlocked), scanText(t, conn,
		"SELECT frontier FROM things_frontier WHERE id = ?", planID),
		"precondition: schema 040 blocks the open observation")
	require.Zero(t, scanInt(t, conn,
		"SELECT is_stale FROM goals_current WHERE id = ?", goalID))
	require.Equal(t, string(FrontierReviewable), scanText(t, conn,
		"SELECT frontier FROM things_frontier WHERE id = ?", stalePlanID),
		"precondition: schema 040 misses the post-achievement task update")
	planUpdatedAt := scanInt(t, conn, "SELECT updated_at FROM things WHERE id = ?", planID)

	pool.Put(conn)
	require.NoError(t, pool.Close())

	database, err := Open(path)
	require.NoError(t, err, "apply migration 041")
	defer database.Close()
	conn, err = database.Conn(ctx)
	require.NoError(t, err)
	defer database.Put(conn)

	after, err := GetThing(conn, planID)
	require.NoError(t, err)
	require.Equal(t, FrontierReviewable, after.Frontier, "migration doesn't reopen a standing achievement")
	require.Len(t, after.Goals, 1)
	assert.False(t, after.Goals[0].IsStale)
	assert.Equal(t, int64(0), scanInt(t, conn,
		"SELECT bound_subtree_version FROM stamps WHERE id = ?", stampID),
		"a stamp newer than its committed subtree binds migration-time version zero")
	staleAfter, err := GetThing(conn, stalePlanID)
	require.NoError(t, err)
	require.Len(t, staleAfter.Goals, 1)
	assert.Equal(t, FrontierBlocked, staleAfter.Frontier,
		"a same-millisecond task update reopens verification during migration")
	assert.True(t, staleAfter.Goals[0].IsStale)
	assert.Equal(t, int64(-1), scanInt(t, conn,
		"SELECT bound_subtree_version FROM stamps WHERE id = ?", staleStampID),
		"the historical change ports to a sentinel that can't equal a current version")
	assert.Zero(t, scanInt(t, conn, "SELECT COUNT(*) FROM committed_subtree_versions"),
		"version rows stay sparse until committed work changes")
	assert.Equal(t, planUpdatedAt, scanInt(t, conn, "SELECT updated_at FROM things WHERE id = ?", planID),
		"migration doesn't rewrite authored thing timestamps")

	viewSQL := scanText(t, conn, "SELECT sql FROM sqlite_schema WHERE name = 'goals_current'")
	assert.Contains(t, viewSQL, "committed_subtree_versions")
	assert.NotContains(t, viewSQL, "RECURSIVE", "goal reads use the materialized version instead of walking the subtree")
	assert.Zero(t, scanInt(t, conn,
		"SELECT COUNT(*) FROM sqlite_schema WHERE name = 'frontier_committed_children'"),
		"the committed-child walk stays in the frontier views")

	setStatus(t, conn, taskID, StatusOpen)
	assert.Equal(t, int64(1), scanInt(t, conn,
		"SELECT version FROM committed_subtree_versions WHERE thing_id = ?", planID))
	setStatus(t, conn, taskID, StatusDone)
	assert.Equal(t, int64(2), scanInt(t, conn,
		"SELECT version FROM committed_subtree_versions WHERE thing_id = ?", planID),
		"reclosing advances rather than restoring the earlier version")

	after, err = GetThing(conn, planID)
	require.NoError(t, err)
	assert.Equal(t, FrontierBlocked, after.Frontier)
	require.Len(t, after.Goals, 1)
	assert.True(t, after.Goals[0].IsStale, "the pre-reopen achievement stays stale after reclose")

	after = stampFirstGoalAchieved(t, conn, after)
	assert.Equal(t, FrontierReviewable, after.Frontier, "re-achievement binds version two")
	assert.False(t, after.Goals[0].IsStale)
	assert.Equal(t, TargetSchemaVersion(), int(scanInt(t, conn, "PRAGMA user_version")))
}

// TestMigration041BackfillsCommittedChildDemotion starts with a terminal task
// that an apply demoted immediately after achieving its ancestor. Both writes
// share a millisecond. Schema 040 has no type history or cross-table write order,
// so migration 041 must treat the tied row update as a possible removal of
// committed work rather than trust the row's current type. The control keeps a
// known observation fresh when its update predates attachment.
func TestMigration041BackfillsCommittedChildDemotion(t *testing.T) {
	ctx := context.Background()
	path := filepath.Join(t.TempDir(), "test.db")

	pool := openBefore(t, path, migration041)
	conn, err := pool.Get(ctx)
	require.NoError(t, err)

	const (
		planID      = "t042demotedplan"
		childID     = "t042demotedchild"
		goalID      = "g042demotedgoal"
		stampID     = "s042demotedstamp"
		notePlanID  = "t042laternoteplan"
		noteID      = "t042laternote"
		noteGoalID  = "g042laternotegoal"
		noteStampID = "s042laternotestamp"
	)
	digest := ContentDigest("ship it", "run the check")
	require.NoError(t, Exec(conn, `INSERT INTO things
		(id, title, status, type, created_at, updated_at, updated_by)
		VALUES
		(?, 'plan with demoted child', 'open', 'plan', 1000, 1000, 'seeder'),
		(?, 'terminal committed child', 'done', 'task', 1100, 1100, 'seeder'),
		(?, 'plan with later note', 'open', 'plan', 1000, 1000, 'seeder'),
		(?, 'note updated before attachment', 'done', 'observation', 1100, 1400, 'seeder')`,
		planID,
		childID,
		notePlanID,
		noteID,
	))
	require.NoError(t, Exec(conn, `INSERT INTO goals
		(id, thing_id, outcome, verification, position, content_digest, created_at, updated_at, updated_by)
		VALUES
		(?, ?, 'ship it', 'run the check', 1, ?, 1000, 1000, 'seeder'),
		(?, ?, 'ship it', 'run the check', 1, ?, 1000, 1000, 'seeder')`,
		goalID,
		planID,
		digest,
		noteGoalID,
		notePlanID,
		digest,
	))
	require.NoError(t, Exec(conn, `INSERT INTO edges
		(source_id, target_id, type, created_at, updated_at, updated_by)
		VALUES
		(?, ?, 'child_of', 1100, 1100, 'seeder'),
		(?, ?, 'child_of', 1500, 1500, 'seeder')`,
		childID,
		planID,
		noteID,
		notePlanID,
	))
	require.NoError(t, WithTx(conn, func() error {
		if err := Exec(conn, `INSERT INTO stamps
			(id, goal_id, verdict, bound_digest, write_order, created_at)
			VALUES
			(?, ?, 'achieved', ?, 1, 1300),
			(?, ?, 'achieved', ?, 2, 1300)`,
			stampID,
			goalID,
			digest,
			noteStampID,
			noteGoalID,
			digest,
		); err != nil {
			return err
		}
		return Exec(conn, `UPDATE things
			SET type = 'observation', updated_at = 1300
			WHERE id = ?`, childID)
	}))

	for _, id := range []string{planID, notePlanID} {
		require.Equal(t, string(FrontierReviewable), scanText(t, conn,
			"SELECT frontier FROM things_frontier WHERE id = ?", id),
			"precondition: schema 040 sees the terminal observation as completed")
	}

	pool.Put(conn)
	require.NoError(t, pool.Close())

	database, err := Open(path)
	require.NoError(t, err, "apply migration 041")
	defer database.Close()
	conn, err = database.Conn(ctx)
	require.NoError(t, err)
	defer database.Put(conn)

	after, err := GetThing(conn, planID)
	require.NoError(t, err)
	require.Len(t, after.Goals, 1)
	assert.Equal(t, FrontierBlocked, after.Frontier,
		"a same-millisecond committed-child demotion reopens verification")
	assert.True(t, after.Goals[0].IsStale)
	assert.False(t, after.Goals[0].IsContentStale)
	assert.Equal(t, int64(-1), scanInt(t, conn,
		"SELECT bound_subtree_version FROM stamps WHERE id = ?", stampID))

	notePlan, err := GetThing(conn, notePlanID)
	require.NoError(t, err)
	require.Len(t, notePlan.Goals, 1)
	assert.Equal(t, FrontierReviewable, notePlan.Frontier,
		"an observation known to predate its attachment doesn't reopen verification")
	assert.False(t, notePlan.Goals[0].IsStale)
	assert.Zero(t, scanInt(t, conn,
		"SELECT bound_subtree_version FROM stamps WHERE id = ?", noteStampID))
	assert.Zero(t, scanInt(t, conn, "SELECT COUNT(*) FROM committed_subtree_versions"),
		"migration backfill keeps the version table sparse")
}

// TestMigration041BackfillsObservationBridgesWithoutCombiningNonOverlappingEdges
// pins path timing independently of intermediate node type. In one transaction,
// an achievement is followed by attaching an observation that already holds a
// committed plan. A control's upper edge ends before achievement and its lower
// edge starts afterward; the gap proves the edges never overlapped and keeps the
// plan out of the root's historical subtree.
func TestMigration041BackfillsObservationBridgesWithoutCombiningNonOverlappingEdges(t *testing.T) {
	ctx := context.Background()
	path := filepath.Join(t.TempDir(), "test.db")

	pool := openBefore(t, path, migration041)
	conn, err := pool.Get(ctx)
	require.NoError(t, err)

	const (
		attachedRootID  = "t042attachedroot"
		attachedNoteID  = "t042attachednote"
		attachedPlanID  = "t042attachedplan"
		attachedGoalID  = "g042attachedgoal"
		attachedStampID = "s042attachedstamp"
		disjointRootID  = "t042disjointroot"
		disjointNoteID  = "t042disjointnote"
		disjointPlanID  = "t042disjointplan"
		disjointGoalID  = "g042disjointgoal"
		disjointStampID = "s042disjointstamp"
	)
	digest := ContentDigest("ship it", "run the check")
	require.NoError(t, Exec(conn, `INSERT INTO things
		(id, title, status, type, created_at, updated_at, updated_by)
		VALUES
		(?, 'root with later bridge', 'open', 'plan', 1000, 1000, 'seeder'),
		(?, 'attached observation', 'open', 'observation', 1000, 1000, 'seeder'),
		(?, 'plan below attached observation', 'done', 'plan', 1000, 1000, 'seeder'),
		(?, 'root with disjoint edges', 'open', 'plan', 1000, 1000, 'seeder'),
		(?, 'disjoint observation', 'open', 'observation', 1000, 1000, 'seeder'),
		(?, 'plan below disjoint observation', 'done', 'plan', 1000, 1000, 'seeder')`,
		attachedRootID,
		attachedNoteID,
		attachedPlanID,
		disjointRootID,
		disjointNoteID,
		disjointPlanID,
	))
	require.NoError(t, Exec(conn, `INSERT INTO goals
		(id, thing_id, outcome, verification, position, content_digest, created_at, updated_at, updated_by)
		VALUES
		(?, ?, 'ship it', 'run the check', 1, ?, 1000, 1000, 'seeder'),
		(?, ?, 'ship it', 'run the check', 1, ?, 1000, 1000, 'seeder')`,
		attachedGoalID,
		attachedRootID,
		digest,
		disjointGoalID,
		disjointRootID,
		digest,
	))
	require.NoError(t, Exec(conn, `INSERT INTO edges
		(source_id, target_id, type, created_at, updated_at, updated_by)
		VALUES
		(?, ?, 'child_of', 1100, 1100, 'seeder'),
		(?, ?, 'child_of', 1000, 1000, 'seeder')`,
		attachedPlanID,
		attachedNoteID,
		disjointNoteID,
		disjointRootID,
	))
	require.NoError(t, Exec(conn, `UPDATE edges
		SET updated_at = 1200, deleted_at = 1200, deleted_by = 'seeder'
		WHERE source_id = ? AND target_id = ? AND type = 'child_of'`,
		disjointNoteID, disjointRootID))
	require.NoError(t, WithTx(conn, func() error {
		if err := Exec(conn, `INSERT INTO stamps
			(id, goal_id, verdict, bound_digest, write_order, created_at)
			VALUES
			(?, ?, 'achieved', ?, 1, 1300),
			(?, ?, 'achieved', ?, 2, 1300)`,
			attachedStampID,
			attachedGoalID,
			digest,
			disjointStampID,
			disjointGoalID,
			digest,
		); err != nil {
			return err
		}
		if err := Exec(conn, `INSERT INTO edges
			(source_id, target_id, type, created_at, updated_at, updated_by)
			VALUES (?, ?, 'child_of', 1300, 1300, 'seeder')`,
			attachedNoteID, attachedRootID); err != nil {
			return err
		}
		return Exec(conn, `INSERT INTO edges
			(source_id, target_id, type, created_at, updated_at, updated_by)
			VALUES (?, ?, 'child_of', 1400, 1400, 'seeder')`,
			disjointPlanID, disjointNoteID)
	}))

	require.Equal(t, string(FrontierBlocked), scanText(t, conn,
		"SELECT frontier FROM things_frontier WHERE id = ?", attachedRootID),
		"precondition: schema 040 blocks the attached observation")
	require.Equal(t, string(FrontierReviewable), scanText(t, conn,
		"SELECT frontier FROM things_frontier WHERE id = ?", disjointRootID),
		"precondition: schema 040 sees no current child")

	pool.Put(conn)
	require.NoError(t, pool.Close())

	database, err := Open(path)
	require.NoError(t, err, "apply migration 041")
	defer database.Close()
	conn, err = database.Conn(ctx)
	require.NoError(t, err)
	defer database.Put(conn)

	attached, err := GetThing(conn, attachedRootID)
	require.NoError(t, err)
	require.Len(t, attached.Goals, 1)
	assert.Equal(t, FrontierBlocked, attached.Frontier,
		"a same-millisecond attachment through an observation reopens verification")
	assert.True(t, attached.Goals[0].IsStale)
	assert.Equal(t, int64(-1), scanInt(t, conn,
		"SELECT bound_subtree_version FROM stamps WHERE id = ?", attachedStampID))

	disjoint, err := GetThing(conn, disjointRootID)
	require.NoError(t, err)
	require.Len(t, disjoint.Goals, 1)
	assert.Equal(t, FrontierReviewable, disjoint.Frontier,
		"edges separated by a time gap don't form a historical committed path")
	assert.False(t, disjoint.Goals[0].IsStale)
	assert.Zero(t, scanInt(t, conn,
		"SELECT bound_subtree_version FROM stamps WHERE id = ?", disjointStampID))
}

// TestMigration041TreatsEqualEdgeBoundariesAsAmbiguousOverlap records both
// possible orders for two edge changes in the achievement millisecond. Linking
// committed work before detaching its observation bridge briefly changes the
// root's subtree. Detaching first doesn't, but both orders persist identical
// interval boundaries, so migration 041 must conservatively stale both stamps.
func TestMigration041TreatsEqualEdgeBoundariesAsAmbiguousOverlap(t *testing.T) {
	ctx := context.Background()
	path := filepath.Join(t.TempDir(), "test.db")

	pool := openBefore(t, path, migration041)
	conn, err := pool.Get(ctx)
	require.NoError(t, err)

	const (
		linkFirstRootID    = "t042linkfirstroot"
		linkFirstNoteID    = "t042linkfirstnote"
		linkFirstPlanID    = "t042linkfirstplan"
		linkFirstGoalID    = "g042linkfirstgoal"
		linkFirstStampID   = "s042linkfirststamp"
		detachFirstRootID  = "t042detachfirstroot"
		detachFirstNoteID  = "t042detachfirstnote"
		detachFirstPlanID  = "t042detachfirstplan"
		detachFirstGoalID  = "g042detachfirstgoal"
		detachFirstStampID = "s042detachfirststamp"
	)
	digest := ContentDigest("ship it", "run the check")
	require.NoError(t, Exec(conn, `INSERT INTO things
		(id, title, status, type, created_at, updated_at, updated_by)
		VALUES
		(?, 'link-first root', 'open', 'plan', 1000, 1000, 'seeder'),
		(?, 'link-first observation', 'open', 'observation', 1000, 1000, 'seeder'),
		(?, 'link-first committed plan', 'done', 'plan', 1000, 1000, 'seeder'),
		(?, 'detach-first root', 'open', 'plan', 1000, 1000, 'seeder'),
		(?, 'detach-first observation', 'open', 'observation', 1000, 1000, 'seeder'),
		(?, 'detach-first committed plan', 'done', 'plan', 1000, 1000, 'seeder')`,
		linkFirstRootID,
		linkFirstNoteID,
		linkFirstPlanID,
		detachFirstRootID,
		detachFirstNoteID,
		detachFirstPlanID,
	))
	require.NoError(t, Exec(conn, `INSERT INTO goals
		(id, thing_id, outcome, verification, position, content_digest, created_at, updated_at, updated_by)
		VALUES
		(?, ?, 'ship it', 'run the check', 1, ?, 1000, 1000, 'seeder'),
		(?, ?, 'ship it', 'run the check', 1, ?, 1000, 1000, 'seeder')`,
		linkFirstGoalID,
		linkFirstRootID,
		digest,
		detachFirstGoalID,
		detachFirstRootID,
		digest,
	))
	require.NoError(t, Exec(conn, `INSERT INTO edges
		(source_id, target_id, type, created_at, updated_at, updated_by)
		VALUES
		(?, ?, 'child_of', 1000, 1000, 'seeder'),
		(?, ?, 'child_of', 1000, 1000, 'seeder')`,
		linkFirstNoteID,
		linkFirstRootID,
		detachFirstNoteID,
		detachFirstRootID,
	))
	require.NoError(t, WithTx(conn, func() error {
		if err := Exec(conn, `INSERT INTO stamps
			(id, goal_id, verdict, bound_digest, write_order, created_at)
			VALUES
			(?, ?, 'achieved', ?, 1, 1300),
			(?, ?, 'achieved', ?, 2, 1300)`,
			linkFirstStampID,
			linkFirstGoalID,
			digest,
			detachFirstStampID,
			detachFirstGoalID,
			digest,
		); err != nil {
			return err
		}
		if err := Exec(conn, `INSERT INTO edges
			(source_id, target_id, type, created_at, updated_at, updated_by)
			VALUES (?, ?, 'child_of', 1300, 1300, 'seeder')`,
			linkFirstPlanID, linkFirstNoteID); err != nil {
			return err
		}
		if err := Exec(conn, `UPDATE edges
			SET updated_at = 1300, deleted_at = 1300, deleted_by = 'seeder'
			WHERE source_id = ? AND target_id = ? AND type = 'child_of'`,
			linkFirstNoteID, linkFirstRootID); err != nil {
			return err
		}
		if err := Exec(conn, `UPDATE edges
			SET updated_at = 1300, deleted_at = 1300, deleted_by = 'seeder'
			WHERE source_id = ? AND target_id = ? AND type = 'child_of'`,
			detachFirstNoteID, detachFirstRootID); err != nil {
			return err
		}
		return Exec(conn, `INSERT INTO edges
			(source_id, target_id, type, created_at, updated_at, updated_by)
			VALUES (?, ?, 'child_of', 1300, 1300, 'seeder')`,
			detachFirstPlanID, detachFirstNoteID)
	}))

	for _, rootID := range []string{linkFirstRootID, detachFirstRootID} {
		require.Equal(t, string(FrontierReviewable), scanText(t, conn,
			"SELECT frontier FROM things_frontier WHERE id = ?", rootID),
			"precondition: schema 040 can't see the transient or ambiguous path")
	}
	pool.Put(conn)
	require.NoError(t, pool.Close())

	database, err := Open(path)
	require.NoError(t, err, "apply migration 041")
	defer database.Close()
	conn, err = database.Conn(ctx)
	require.NoError(t, err)
	defer database.Put(conn)

	for _, tc := range []struct {
		name    string
		rootID  string
		stampID string
	}{
		{name: "link then detach", rootID: linkFirstRootID, stampID: linkFirstStampID},
		{name: "detach then link", rootID: detachFirstRootID, stampID: detachFirstStampID},
	} {
		t.Run(tc.name, func(t *testing.T) {
			root, err := GetThing(conn, tc.rootID)
			require.NoError(t, err)
			require.Len(t, root.Goals, 1)
			assert.Equal(t, FrontierBlocked, root.Frontier)
			assert.True(t, root.Goals[0].IsStale)
			assert.False(t, root.Goals[0].IsContentStale)
			assert.Equal(t, int64(-1), scanInt(t, conn,
				"SELECT bound_subtree_version FROM stamps WHERE id = ?", tc.stampID))
		})
	}
}

// TestMigration041BackfillsRemovedEdgesByAchievementTimeline pins both sides
// of the historical boundary. A task detached before achievement isn't part of
// what the stamp verified, even if it changes later under another plan. A second
// achievement is followed by detaching its task in the same transaction and
// millisecond; that ambiguous edge change must stale the achievement even though
// the detached task row itself didn't change.
func TestMigration041BackfillsRemovedEdgesByAchievementTimeline(t *testing.T) {
	ctx := context.Background()
	path := filepath.Join(t.TempDir(), "test.db")

	pool := openBefore(t, path, migration041)
	conn, err := pool.Get(ctx)
	require.NoError(t, err)

	const (
		planID         = "t042detachedplan"
		otherPlanID    = "t042otherplan"
		taskID         = "t042detachedtask"
		goalID         = "g042detachedgoal"
		stampID        = "s042detachedstamp"
		removedPlanID  = "t042removedplan"
		removedTaskID  = "t042removedtask"
		removedGoalID  = "g042removedgoal"
		removedStampID = "s042removedstamp"
	)
	digest := ContentDigest("ship it", "run the check")
	require.NoError(t, Exec(conn, `INSERT INTO things
		(id, title, status, type, created_at, updated_at, updated_by)
		VALUES
		(?, 'plan achieved after detach', 'open', 'plan', 1000, 1000, 'seeder'),
		(?, 'unrelated plan', 'open', 'plan', 1000, 1000, 'seeder'),
		(?, 'task edited elsewhere', 'done', 'task', 1050, 1500, 'seeder'),
		(?, 'plan achieved before detach', 'open', 'plan', 1000, 1000, 'seeder'),
		(?, 'task detached later', 'done', 'task', 1050, 1050, 'seeder')`,
		planID,
		otherPlanID,
		taskID,
		removedPlanID,
		removedTaskID,
	))
	require.NoError(t, Exec(conn, `INSERT INTO goals
		(id, thing_id, outcome, verification, position, content_digest, created_at, updated_at, updated_by)
		VALUES
		(?, ?, 'ship it', 'run the check', 1, ?, 1000, 1000, 'seeder'),
		(?, ?, 'ship it', 'run the check', 1, ?, 1000, 1000, 'seeder')`,
		goalID,
		planID,
		digest,
		removedGoalID,
		removedPlanID,
		digest,
	))
	require.NoError(t, Exec(conn, `INSERT INTO edges
		(source_id, target_id, type, created_at, updated_at, updated_by, deleted_at, deleted_by)
		VALUES
		(?, ?, 'child_of', 1050, 1200, 'seeder', 1200, 'seeder'),
		(?, ?, 'child_of', 1200, 1200, 'seeder', NULL, NULL),
		(?, ?, 'child_of', 1050, 1050, 'seeder', NULL, NULL)`,
		taskID,
		planID,
		taskID,
		otherPlanID,
		removedTaskID,
		removedPlanID,
	))
	require.NoError(t, WithTx(conn, func() error {
		if err := Exec(conn, `INSERT INTO stamps
			(id, goal_id, verdict, bound_digest, write_order, created_at)
			VALUES
			(?, ?, 'achieved', ?, 1, 1300),
			(?, ?, 'achieved', ?, 2, 1300)`,
			stampID,
			goalID,
			digest,
			removedStampID,
			removedGoalID,
			digest,
		); err != nil {
			return err
		}
		return Exec(conn, `UPDATE edges
			SET updated_at = 1300, deleted_at = 1300, deleted_by = 'seeder'
			WHERE source_id = ? AND target_id = ? AND type = 'child_of'`,
			removedTaskID, removedPlanID)
	}))

	require.Equal(t, string(FrontierReviewable), scanText(t, conn,
		"SELECT frontier FROM things_frontier WHERE id = ?", planID),
		"precondition: schema 040 sees the plan as childless when it's achieved")
	require.Equal(t, string(FrontierReviewable), scanText(t, conn,
		"SELECT frontier FROM things_frontier WHERE id = ?", removedPlanID),
		"precondition: schema 040 can't see that the edge moved after achievement")

	pool.Put(conn)
	require.NoError(t, pool.Close())

	database, err := Open(path)
	require.NoError(t, err, "apply migration 041")
	defer database.Close()
	conn, err = database.Conn(ctx)
	require.NoError(t, err)
	defer database.Put(conn)

	after, err := GetThing(conn, planID)
	require.NoError(t, err)
	require.Len(t, after.Goals, 1)
	assert.Equal(t, FrontierReviewable, after.Frontier,
		"migration doesn't bind the stamp to a branch detached before achievement")
	assert.False(t, after.Goals[0].IsStale)
	assert.Zero(t, scanInt(t, conn,
		"SELECT bound_subtree_version FROM stamps WHERE id = ?", stampID))

	removedAfter, err := GetThing(conn, removedPlanID)
	require.NoError(t, err)
	require.Len(t, removedAfter.Goals, 1)
	assert.Equal(t, FrontierBlocked, removedAfter.Frontier,
		"a same-millisecond edge removal reopens verification")
	assert.True(t, removedAfter.Goals[0].IsStale)
	assert.False(t, removedAfter.Goals[0].IsContentStale)
	assert.Equal(t, int64(-1), scanInt(t, conn,
		"SELECT bound_subtree_version FROM stamps WHERE id = ?", removedStampID))
}

// TestCommittedSubtreeMovingObservationBranchAdvancesBothPlans exercises the two
// write triggers used by the executing procedure's observation move. A branch
// with committed descendants leaves one plan and enters another in one
// transaction, so both plans' standing achievements must become stale.
func TestCommittedSubtreeMovingObservationBranchAdvancesBothPlans(t *testing.T) {
	_, conn := connForTest(t)
	oldPlan := mkReady(t, conn, "old plan")
	newPlan := mkReady(t, conn, "new plan")
	observation := mkObservation(t, conn, "review branch")
	committed := mkPlan(t, conn, "finished committed descendant", "child body")
	link(t, conn, committed.ID, observation.ID, EdgeTypeChildOf)
	setStatus(t, conn, committed.ID, StatusDone)
	link(t, conn, observation.ID, oldPlan.ID, EdgeTypeChildOf)

	oldPlan = stampFirstGoalAchieved(t, conn, oldPlan)
	newPlan = stampFirstGoalAchieved(t, conn, newPlan)
	require.Equal(t, FrontierReviewable, oldPlan.Frontier)
	require.Equal(t, FrontierReviewable, newPlan.Frontier)

	version := func(planID string) int64 {
		return scanInt(t, conn, `SELECT COALESCE(
			(SELECT version FROM committed_subtree_versions WHERE thing_id = ?), 0)`, planID)
	}
	oldVersion := version(oldPlan.ID)
	newVersion := version(newPlan.ID)

	require.NoError(t, WithTx(conn, func() error {
		if _, err := CreateEdge(conn, observation.ID, newPlan.ID, CreateEdgeParams{Type: EdgeTypeChildOf}); err != nil {
			return err
		}
		_, err := DeleteEdge(conn, observation.ID, oldPlan.ID, DeleteEdgeParams{Type: EdgeTypeChildOf})
		return err
	}))

	assert.Equal(t, oldVersion+1, version(oldPlan.ID), "removing the committed branch advances the old plan")
	assert.Equal(t, newVersion+1, version(newPlan.ID), "adding the committed branch advances the new plan")
	for _, plan := range []Thing{oldPlan, newPlan} {
		got, err := GetThing(conn, plan.ID)
		require.NoError(t, err)
		require.Len(t, got.Goals, 1)
		assert.Equal(t, FrontierBlocked, got.Frontier)
		assert.True(t, got.Goals[0].IsStale)
		assert.False(t, got.Goals[0].IsContentStale)
		assert.Equal(t, []FrontierReason{{Type: FrontierReasonGoalUnapproved, ThingID: got.Goals[0].ID}},
			got.FrontierReasons, "the terminal committed descendant adds no open-child reason")
	}
}
