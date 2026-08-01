package db

import (
	"encoding/json"
	"errors"
	"strconv"
	"strings"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"zombiezen.com/go/sqlite"
)

// mkTaskScoped creates a scoped task and links it under parentID in one
// transaction, the only legal way to author a task.
func mkTaskScoped(t *testing.T, conn *sqlite.Conn, title, parentID string, scopes ...string) Thing {
	t.Helper()
	var task Thing
	err := WithTx(conn, func() error {
		var err error
		task, err = CreateThing(conn, CreateParams{
			Title:  title,
			Type:   TypeTask,
			Scopes: scopes,
		})
		if err != nil {
			return err
		}
		_, err = CreateEdge(conn, task.ID, parentID, CreateEdgeParams{Type: EdgeTypeChildOf})
		return err
	})
	require.NoErrorf(t, err, "mkTaskScoped(%s)", title)
	return task
}

// TestScopeMatchSQL pins the predicate builder directly. Its end-to-end matching
// behaviour (any-of, union, json_each unrolling) is covered by
// TestListThingsScopeFilter; this guards the rendered SQL shape itself —
// json_each over the alias's scopes column, placeholder count, no properties
// join.
func TestScopeMatchSQL(t *testing.T) {
	// Single value: json_each over the alias's scopes column, one placeholder.
	got := scopeMatchSQL("t", 1)
	assert.Contains(t, got, "json_each(t.scopes)")
	assert.Contains(t, got, "je.value IN (?)")
	assert.NotContains(t, got, "properties", "filters the column, not a properties join")
	assert.Equal(t, 1, strings.Count(got, "?"))

	// Multiple values: comma-separated placeholders with no trailing comma.
	got3 := scopeMatchSQL("things_live", 3)
	assert.Contains(t, got3, "json_each(things_live.scopes)")
	assert.Contains(t, got3, "je.value IN (?, ?, ?)")
	assert.Equal(t, 3, strings.Count(got3, "?"))
	assert.NotContains(t, got3, "?, )", "no dangling placeholder comma")

	// Zero values: must not panic and must return a never-true predicate.
	got0 := scopeMatchSQL("t", 0)
	assert.Equal(t, "0", got0, "n==0 returns never-true predicate without panicking")
}

// TestDistinctScopes pins the three behaviors DistinctScopes promises: json_each
// unrolls a multi-value scopes array (both values appear), DISTINCT collapses a
// value two things share, and the sort is by value ascending. A soft-deleted
// thing's scope is excluded (things_live).
func TestDistinctScopes(t *testing.T) {
	_, conn := connForTest(t)

	// A thing in two projects, a second thing sharing one of them (dup), and a
	// third whose scope only exists on a thing we then delete.
	mkThingScoped(t, conn, "multi", "project:b", "project:a")
	mkThingScoped(t, conn, "dup", "project:a")
	gone := mkThingScoped(t, conn, "gone", "project:z")
	_, _, err := DeleteThing(conn, gone.ID)
	require.NoError(t, err)

	scopes, err := DistinctScopes(conn)
	require.NoError(t, err)
	// project:a once (deduped), project:b once (unrolled from the multi-value
	// array), sorted ascending; project:z absent because its only thing is deleted.
	assert.Equal(t, []string{"project:a", "project:b"}, scopes)
}

// TestSurveyScopes exercises the full scope-list aggregation: live status
// counts, tombstoned rows, activity timestamps, the synthetic unscoped row,
// symmetric shared-with counts, and live-edge crossing counts. Every fixture is
// created explicitly; nothing depends on the dev-store seed.
func TestSurveyScopes(t *testing.T) {
	_, conn := connForTest(t)

	_ = mkThingScoped(t, conn, "unscoped") // no scope

	alphaPlan, err := CreateThing(conn, CreateParams{
		Title:  "alpha plan",
		Type:   TypePlan,
		Scopes: []string{"project:alpha"},
		Goals:  []GoalDeclaration{{Outcome: "o", Verification: "v"}},
	})
	require.NoError(t, err)

	alphaDone := mkThingScoped(t, conn, "alpha done", "project:alpha")
	done := StatusDone
	_, _, err = UpdateThing(conn, alphaDone.ID, UpdateParams{Status: &done, Message: "closed"})
	require.NoError(t, err)

	alphaCanceled := mkThingScoped(t, conn, "alpha canceled", "project:alpha")
	canceled := StatusCanceled
	_, _, err = UpdateThing(conn, alphaCanceled.ID, UpdateParams{Status: &canceled, Message: "nope"})
	require.NoError(t, err)

	alphaDeleted := mkThingScoped(t, conn, "alpha deleted", "project:alpha")
	_, _, err = DeleteThing(conn, alphaDeleted.ID)
	require.NoError(t, err)

	_ = mkThingScoped(t, conn, "shared", "project:alpha", "project:beta")

	betaNode := mkThingScoped(t, conn, "beta node", "project:beta")
	_, err = CreateEdge(conn, betaNode.ID, alphaPlan.ID, CreateEdgeParams{Type: EdgeTypeRelatesTo})
	require.NoError(t, err)

	gammaOnly := mkThingScoped(t, conn, "gamma only", "project:gamma")
	_, _, err = DeleteThing(conn, gammaOnly.ID)
	require.NoError(t, err)

	entries, err := SurveyScopes(conn, map[string]bool{"project:alpha": true})
	require.NoError(t, err)

	byScope := map[string]*ScopeListEntry{}
	var unscopedEntry *ScopeListEntry
	for i := range entries {
		e := &entries[i]
		if e.Scope == nil {
			unscopedEntry = e
			continue
		}
		byScope[*e.Scope] = e
	}

	require.NotNil(t, unscopedEntry, "synthetic unscoped row present")
	assert.Nil(t, unscopedEntry.Scope)
	assert.False(t, unscopedEntry.Resolved)
	assert.Equal(t, ScopeCounts{Open: 1, Done: 0, Canceled: 0, Deleted: 0}, unscopedEntry.Counts)

	alpha := byScope["project:alpha"]
	require.NotNil(t, alpha, "project:alpha entry present")
	assert.True(t, alpha.Resolved)
	// plan (open), done, canceled, shared + the deleted row.
	assert.Equal(t, ScopeCounts{Open: 2, Done: 1, Canceled: 1, Deleted: 1}, alpha.Counts)
	assert.Equal(t, []ScopeShared{{Scope: "project:beta", Things: 1}}, alpha.SharedWith)
	assert.Equal(t, []ScopeCrossing{{Scope: new("project:beta"), Edges: 1}}, alpha.Crossing, "one live relates_to edge reaches a beta-scoped node")

	beta := byScope["project:beta"]
	require.NotNil(t, beta, "project:beta entry present")
	assert.False(t, beta.Resolved)
	assert.Equal(t, ScopeCounts{Open: 2, Done: 0, Canceled: 0, Deleted: 0}, beta.Counts)
	assert.Equal(t, []ScopeShared{{Scope: "project:alpha", Things: 1}}, beta.SharedWith)
	assert.Equal(t, []ScopeCrossing{{Scope: new("project:alpha"), Edges: 1}}, beta.Crossing, "same edge counted from the beta side")

	gamma := byScope["project:gamma"]
	require.NotNil(t, gamma, "tombstoned-only scope present")
	assert.False(t, gamma.Resolved)
	assert.Equal(t, ScopeCounts{Open: 0, Done: 0, Canceled: 0, Deleted: 1}, gamma.Counts)
	assert.Empty(t, gamma.SharedWith)
	assert.Empty(t, gamma.Crossing)

	// Entries are sorted by last_activity descending. The most recently touched
	// scopes are alpha and beta (edge creation), then gamma, then unscoped.
	require.Len(t, entries, 4)
	gotOrder := make([]string, len(entries))
	for i, e := range entries {
		if e.Scope == nil {
			gotOrder[i] = "<unscoped>"
			continue
		}
		gotOrder[i] = *e.Scope
	}
	// The synthetic row sorts last among equal timestamps; the rest sort by
	// scope ascending when last_activity ties. We only assert the unscoped row
	// is last because real-time creation order is otherwise deterministic.
	assert.Equal(t, "<unscoped>", gotOrder[len(gotOrder)-1], "unscoped row sorts last")

	// Timestamps are present and non-empty for every represented scope.
	for _, e := range entries {
		assert.NotEmpty(t, e.FirstActivity, "scope %v first_activity", e.Scope)
		assert.NotEmpty(t, e.LastActivity, "scope %v last_activity", e.Scope)
		assert.GreaterOrEqual(t, e.LastActivity, e.FirstActivity, "last activity not before first")
	}
}

// TestSurveyScopesEmptyStore verifies the survey returns no rows for a brand-new
// store rather than crashing or emitting a phantom unscoped row.
func TestSurveyScopesEmptyStore(t *testing.T) {
	_, conn := connForTest(t)
	entries, err := SurveyScopes(conn, nil)
	require.NoError(t, err)
	assert.Empty(t, entries)
}

// TestSurveyScopesRespectsResolvedSet checks that Resolved flips with the passed
// resolved set, including when it is empty (no cwd resolution).
func TestSurveyScopesRespectsResolvedSet(t *testing.T) {
	_, conn := connForTest(t)
	mkThingScoped(t, conn, "scoped", "project:x")

	resolved, err := SurveyScopes(conn, map[string]bool{"project:x": true})
	require.NoError(t, err)
	require.Len(t, resolved, 1)
	assert.True(t, resolved[0].Resolved)

	unresolved, err := SurveyScopes(conn, nil)
	require.NoError(t, err)
	require.Len(t, unresolved, 1)
	assert.False(t, unresolved[0].Resolved)
}

// TestSurveyScopesCrossingUnscoped counts live edges between a scoped row and
// an unscoped row on both sides. The scoped side reports the synthetic unscoped
// counterpart as a nil scope; the synthetic unscoped scope entry reports the
// scoped side as its counterpart.
func TestSurveyScopesCrossingUnscoped(t *testing.T) {
	_, conn := connForTest(t)

	alpha := mkThingScoped(t, conn, "alpha", "project:alpha")
	unscoped := mkThingScoped(t, conn, "unscoped")
	_, err := CreateEdge(conn, alpha.ID, unscoped.ID, CreateEdgeParams{Type: EdgeTypeRelatesTo})
	require.NoError(t, err)

	entries, err := SurveyScopes(conn, nil)
	require.NoError(t, err)

	byScope := map[string]*ScopeListEntry{}
	var unscopedEntry *ScopeListEntry
	for i := range entries {
		e := &entries[i]
		if e.Scope == nil {
			unscopedEntry = e
			continue
		}
		byScope[*e.Scope] = e
	}

	alphaEntry := byScope["project:alpha"]
	require.NotNil(t, alphaEntry)
	require.Len(t, alphaEntry.Crossing, 1)
	assert.Nil(t, alphaEntry.Crossing[0].Scope)
	assert.Equal(t, 1, alphaEntry.Crossing[0].Edges)

	require.NotNil(t, unscopedEntry)
	require.Len(t, unscopedEntry.Crossing, 1)
	assert.Equal(t, "project:alpha", *unscopedEntry.Crossing[0].Scope)
	assert.Equal(t, 1, unscopedEntry.Crossing[0].Edges)
}

// TestSurveyScopesDoesNotCrossBothUnscoped confirms that an edge between two
// unscoped rows isn't reported as a project-boundary crossing.
func TestSurveyScopesDoesNotCrossBothUnscoped(t *testing.T) {
	_, conn := connForTest(t)

	left := mkThingScoped(t, conn, "left")
	right := mkThingScoped(t, conn, "right")
	_, err := CreateEdge(conn, left.ID, right.ID, CreateEdgeParams{Type: EdgeTypeRelatesTo})
	require.NoError(t, err)

	entries, err := SurveyScopes(conn, nil)
	require.NoError(t, err)
	require.Len(t, entries, 1)
	assert.Nil(t, entries[0].Scope)
	assert.Empty(t, entries[0].Crossing)
}

// TestDeleteScopeMultipleCandidates exercises the json_each CTE path used to
// bind many candidate ids as a single parameter.
func TestDeleteScopeMultipleCandidates(t *testing.T) {
	_, conn := connForTest(t)

	ids := make([]string, 0, 5)
	for i := range 5 {
		thing := mkThingScoped(t, conn, "alpha-only-"+strconv.Itoa(i), "project:alpha")
		ids = append(ids, thing.ID)
	}

	result, err := DeleteScope(conn, "project:alpha", false)
	require.NoError(t, err)
	assert.Equal(t, 5, result.ThingsDeleted)
	assert.Equal(t, 0, result.ThingsKept)
	assert.Equal(t, 0, result.EdgesSevered)

	for _, id := range ids {
		assert.Zero(t, scanInt(t, conn, `SELECT COUNT(*) FROM things WHERE id = ?`, id))
	}
}

// TestSurveyScopesDeduplicatesDuplicateIds proves that a row with duplicate
// copies of the same scope id contributes one row to the survey counts, not
// one per array element.
func TestSurveyScopesDeduplicatesDuplicateIds(t *testing.T) {
	_, conn := connForTest(t)

	// One row with a duplicated scope id and one row with a normal single id.
	mkThingScoped(t, conn, "dup alpha", "project:alpha", "project:alpha")
	mkThingScoped(t, conn, "single alpha", "project:alpha")

	// A shared row where both scopes appear twice; shared count must be 1.
	mkThingScoped(t, conn, "dup both", "project:alpha", "project:alpha", "project:beta", "project:beta")

	// A live edge between duplicate-scoped endpoints must still count once.
	left := mkThingScoped(t, conn, "left", "project:alpha", "project:alpha")
	right := mkThingScoped(t, conn, "right", "project:beta", "project:beta")
	_, err := CreateEdge(conn, left.ID, right.ID, CreateEdgeParams{Type: EdgeTypeRelatesTo})
	require.NoError(t, err)

	entries, err := SurveyScopes(conn, nil)
	require.NoError(t, err)

	byScope := map[string]*ScopeListEntry{}
	for i := range entries {
		e := &entries[i]
		if e.Scope != nil {
			byScope[*e.Scope] = e
		}
	}

	alpha := byScope["project:alpha"]
	require.NotNil(t, alpha)
	// Four distinct rows carry project:alpha, even though some rows duplicate
	// the id inside their scopes array.
	assert.Equal(t, ScopeCounts{Open: 4, Done: 0, Canceled: 0, Deleted: 0}, alpha.Counts, "duplicate ids do not inflate counts")
	assert.Equal(t, []ScopeShared{{Scope: "project:beta", Things: 1}}, alpha.SharedWith, "duplicate ids do not inflate shared-with count")
	assert.Equal(t, []ScopeCrossing{{Scope: new("project:beta"), Edges: 1}}, alpha.Crossing, "duplicate ids do not inflate crossing count")
}

// TestRenameScopeFresh exercises a rename where the target does not yet exist.
// The old scope is removed from every matching row and the target is not
// reported as a merge.
func TestRenameScopeFresh(t *testing.T) {
	_, conn := connForTest(t)

	thing := mkThingScoped(t, conn, "alpha only", "project:alpha")

	result, err := RenameScope(conn, "project:alpha", "project:beta")
	require.NoError(t, err)
	assert.Equal(t, RenameScopeResult{ThingsRewritten: 1, Merged: false}, result)

	got, err := GetThing(conn, thing.ID)
	require.NoError(t, err)
	assert.Equal(t, []string{"project:beta"}, got.Scopes)

	oldRows, err := ListThings(conn, ListParams{Scope: []string{"project:alpha"}})
	require.NoError(t, err)
	assert.Empty(t, oldRows)

	newRows, err := ListThings(conn, ListParams{Scope: []string{"project:beta"}})
	require.NoError(t, err)
	assert.Len(t, newRows, 1)
	assert.Equal(t, thing.ID, newRows[0].ID)
}

// TestRenameScopeMerge exercises merging into a scope that already exists.
// Rows carrying both ids collapse to a single copy of the target.
func TestRenameScopeMerge(t *testing.T) {
	_, conn := connForTest(t)

	// One row carries only the old scope, one carries both, one carries only
	// the new scope.
	oldOnly := mkThingScoped(t, conn, "old only", "project:alpha")
	shared := mkThingScoped(t, conn, "shared", "project:alpha", "project:beta")
	newOnly := mkThingScoped(t, conn, "new only", "project:beta")

	result, err := RenameScope(conn, "project:alpha", "project:beta")
	require.NoError(t, err)
	assert.Equal(t, RenameScopeResult{ThingsRewritten: 2, Merged: true}, result)

	for _, id := range []string{oldOnly.ID, shared.ID} {
		got, err := GetThing(conn, id)
		require.NoError(t, err)
		assert.Equal(t, []string{"project:beta"}, got.Scopes)
	}

	gotNew, err := GetThing(conn, newOnly.ID)
	require.NoError(t, err)
	assert.Equal(t, []string{"project:beta"}, gotNew.Scopes)
}

// TestRenameScopeDeduplicates treats the scopes array as a set, removing
// duplicate copies of either the old or the new id produced by earlier bugs.
func TestRenameScopeDeduplicates(t *testing.T) {
	_, conn := connForTest(t)

	thing := mkThingScoped(t, conn, "duplicates", "project:alpha", "project:alpha", "project:beta", "project:beta")

	result, err := RenameScope(conn, "project:alpha", "project:gamma")
	require.NoError(t, err)
	assert.Equal(t, RenameScopeResult{ThingsRewritten: 1, Merged: false}, result)

	got, err := GetThing(conn, thing.ID)
	require.NoError(t, err)
	assert.Equal(t, []string{"project:beta", "project:gamma"}, got.Scopes)
}

// TestRenameScopeTombstonedRows rewrites scopes on deleted rows as well as
// live ones. Deleted rows are read from the raw things table because the live
// views filter them out.
func TestRenameScopeTombstonedRows(t *testing.T) {
	_, conn := connForTest(t)

	live := mkThingScoped(t, conn, "live", "project:old")
	deleted := mkThingScoped(t, conn, "deleted", "project:old")
	_, _, err := DeleteThing(conn, deleted.ID)
	require.NoError(t, err)

	result, err := RenameScope(conn, "project:old", "project:new")
	require.NoError(t, err)
	assert.Equal(t, RenameScopeResult{ThingsRewritten: 2, Merged: false}, result)

	liveGot, err := GetThing(conn, live.ID)
	require.NoError(t, err)
	assert.Equal(t, []string{"project:new"}, liveGot.Scopes)

	deletedScopes := rawScopes(t, conn, deleted.ID)
	assert.Equal(t, []string{"project:new"}, deletedScopes)

	// No row retains the old id anywhere.
	count := scanInt(t, conn, `SELECT COUNT(DISTINCT things.id) FROM things, json_each(things.scopes) WHERE json_each.value = ?`, "project:old")
	assert.Zero(t, count)
}

// TestRenameScopeUnknownOld errors when the old id matches no row.
func TestRenameScopeUnknownOld(t *testing.T) {
	_, conn := connForTest(t)

	_, err := RenameScope(conn, "project:nobody", "project:anything")
	require.Error(t, err)
	var validationErr *ValidationError
	require.True(t, errors.As(err, &validationErr))
	assert.Equal(t, "from", validationErr.Field)
}

// TestRenameScopeSameID errors when the old and new ids are identical.
func TestRenameScopeSameID(t *testing.T) {
	_, conn := connForTest(t)

	_, err := RenameScope(conn, "project:same", "project:same")
	require.Error(t, err)
	var validationErr *ValidationError
	require.True(t, errors.As(err, &validationErr))
	assert.Equal(t, "from", validationErr.Field)
}

// rawScopes returns the scopes JSON for a row directly from the things table,
// including tombstoned rows.
func rawScopes(t *testing.T, conn *sqlite.Conn, thingID string) []string {
	t.Helper()
	var raw string
	err := QueryRow(conn, "SELECT scopes FROM things WHERE id = ?", func(stmt *sqlite.Stmt) error {
		raw = stmt.ColumnText(0)
		return nil
	}, thingID)
	require.NoError(t, err)
	var scopes []string
	require.NoError(t, json.Unmarshal([]byte(raw), &scopes))
	return scopes
}

// TestDeleteScopeDryRunConsistent proves repeated dry runs see the same
// snapshot and never mutate the store.
func TestDeleteScopeDryRunConsistent(t *testing.T) {
	_, conn := connForTest(t)
	thing := mkThingScoped(t, conn, "alpha only", "project:alpha")

	first, err := DeleteScope(conn, "project:alpha", true)
	require.NoError(t, err)

	second, err := DeleteScope(conn, "project:alpha", true)
	require.NoError(t, err)

	assert.Equal(t, first, second)
	got, err := GetThing(conn, thing.ID)
	require.NoError(t, err)
	assert.Equal(t, thing.ID, got.ID)
}

// TestDeleteScopePreviewDoesNotMutate proves dry-run mode computes counts and
// stranded tasks without writing anything.
func TestDeleteScopePreviewDoesNotMutate(t *testing.T) {
	_, conn := connForTest(t)
	thing := mkThingScoped(t, conn, "alpha only", "project:alpha")

	result, err := DeleteScope(conn, "project:alpha", true)
	require.NoError(t, err)
	assert.Equal(t, "project:alpha", result.Scope)
	assert.True(t, result.DryRun)
	assert.Equal(t, 1, result.ThingsDeleted)
	assert.Equal(t, 0, result.ThingsKept)
	assert.Equal(t, 0, result.EdgesSevered)
	assert.Empty(t, result.StrandedTasks)

	got, err := GetThing(conn, thing.ID)
	require.NoError(t, err)
	assert.Equal(t, thing.ID, got.ID)
}

// TestDeleteScopeSoleScopeHardDeletesAndCascades covers the target-only case:
// the rows and every owned edge/property/comment go away through the schema's
// ON DELETE CASCADE.
func TestDeleteScopeSoleScopeHardDeletesAndCascades(t *testing.T) {
	_, conn := connForTest(t)

	plan, err := CreateThing(conn, CreateParams{
		Title:  "plan in alpha",
		Type:   TypePlan,
		Scopes: []string{"project:alpha"},
	})
	require.NoError(t, err)
	task := mkTaskScoped(t, conn, "task in alpha", plan.ID, "project:alpha")
	require.NoError(t, SetProperties(conn, plan.ID, map[string]json.RawMessage{"k": []byte(`"v"`)}))
	_, err = CreateComment(conn, CreateCommentParams{Body: "note"}, []string{plan.ID})
	require.NoError(t, err)

	result, err := DeleteScope(conn, "project:alpha", false)
	require.NoError(t, err)
	assert.Equal(t, 2, result.ThingsDeleted)
	assert.Equal(t, 0, result.ThingsKept)
	assert.Equal(t, 1, result.EdgesSevered)
	assert.Empty(t, result.StrandedTasks)
	assert.False(t, result.DryRun)

	assert.Zero(t, scanInt(t, conn, `SELECT COUNT(*) FROM things WHERE id IN (?, ?)`, plan.ID, task.ID))
	assert.Zero(t, scanInt(t, conn, `SELECT COUNT(*) FROM properties WHERE thing_id = ?`, plan.ID))
	assert.Zero(t, scanInt(t, conn, `SELECT COUNT(*) FROM comments WHERE thing_id = ?`, plan.ID))
	assert.Zero(t, scanInt(t, conn, `SELECT COUNT(*) FROM edges WHERE source_id = ? OR target_id = ?`, plan.ID, plan.ID))
}

// TestDeleteScopeSharedScopeSurvives checks that a row carrying another scope
// is kept and the target is stripped from it.
func TestDeleteScopeSharedScopeSurvives(t *testing.T) {
	_, conn := connForTest(t)

	shared := mkThingScoped(t, conn, "shared", "project:alpha", "project:beta")

	result, err := DeleteScope(conn, "project:alpha", false)
	require.NoError(t, err)
	assert.Equal(t, 0, result.ThingsDeleted)
	assert.Equal(t, 1, result.ThingsKept)
	assert.Equal(t, 0, result.EdgesSevered)

	got, err := GetThing(conn, shared.ID)
	require.NoError(t, err)
	assert.Equal(t, []string{"project:beta"}, got.Scopes)
}

// TestDeleteScopeDeduplicates treats duplicate copies of the target and of
// survivor scopes as a set, normalizing the resulting array.
func TestDeleteScopeDeduplicates(t *testing.T) {
	_, conn := connForTest(t)

	onlyDup := mkThingScoped(t, conn, "only dup", "project:alpha", "project:alpha")
	sharedDup := mkThingScoped(t, conn, "shared dup", "project:alpha", "project:alpha", "project:beta", "project:beta")

	result, err := DeleteScope(conn, "project:alpha", false)
	require.NoError(t, err)
	assert.Equal(t, 1, result.ThingsDeleted)
	assert.Equal(t, 1, result.ThingsKept)

	count := scanInt(t, conn, `SELECT COUNT(*) FROM things WHERE id = ?`, onlyDup.ID)
	assert.Zero(t, count)

	assert.Equal(t, []string{"project:beta"}, rawScopes(t, conn, sharedDup.ID))
}

// TestDeleteScopeUnscopedUntouched proves rows with an empty scopes array are
// left alone even when other rows for the same scope are deleted.
func TestDeleteScopeUnscopedUntouched(t *testing.T) {
	_, conn := connForTest(t)

	unscoped := mkThingScoped(t, conn, "unscoped")
	_ = mkThingScoped(t, conn, "alpha", "project:alpha")

	before := scanInt(t, conn, `SELECT COUNT(*) FROM things WHERE json_array_length(scopes) = 0`)

	result, err := DeleteScope(conn, "project:alpha", false)
	require.NoError(t, err)
	assert.Equal(t, 1, result.ThingsDeleted)
	assert.Equal(t, 0, result.ThingsKept)

	after := scanInt(t, conn, `SELECT COUNT(*) FROM things WHERE json_array_length(scopes) = 0`)
	assert.Equal(t, before, after)

	got, err := GetThing(conn, unscoped.ID)
	require.NoError(t, err)
	assert.Equal(t, unscoped.ID, got.ID)
	assert.Empty(t, got.Scopes)
}

// TestDeleteScopeTombstonedRows removes the scope from soft-deleted rows too:
// target-only tombstoned things are hard-deleted, not left as data-less
// tombstones.
func TestDeleteScopeTombstonedRows(t *testing.T) {
	_, conn := connForTest(t)

	live := mkThingScoped(t, conn, "live", "project:alpha")
	dead := mkThingScoped(t, conn, "dead", "project:alpha")
	_, _, err := DeleteThing(conn, dead.ID)
	require.NoError(t, err)

	result, err := DeleteScope(conn, "project:alpha", false)
	require.NoError(t, err)
	assert.Equal(t, 2, result.ThingsDeleted)
	assert.Equal(t, 0, result.ThingsKept)

	assert.Zero(t, scanInt(t, conn, `SELECT COUNT(*) FROM things WHERE id IN (?, ?)`, live.ID, dead.ID))
	assert.Zero(t, scanInt(t, conn, `SELECT COUNT(*) FROM things, json_each(things.scopes) WHERE json_each.value = ?`, "project:alpha"))
}

// TestDeleteScopeEdgeCounts counts only live edges removed by the delete,
// including edges between two deleted rows and edges crossing to a survivor.
func TestDeleteScopeEdgeCounts(t *testing.T) {
	_, conn := connForTest(t)

	a := mkThingScoped(t, conn, "a", "project:alpha")
	b := mkThingScoped(t, conn, "b", "project:alpha")
	c := mkThingScoped(t, conn, "c", "project:beta")

	_, err := CreateEdge(conn, a.ID, b.ID, CreateEdgeParams{Type: EdgeTypeRelatesTo})
	require.NoError(t, err)
	_, err = CreateEdge(conn, a.ID, c.ID, CreateEdgeParams{Type: EdgeTypeRelatesTo})
	require.NoError(t, err)

	result, err := DeleteScope(conn, "project:alpha", false)
	require.NoError(t, err)
	assert.Equal(t, 2, result.ThingsDeleted)
	assert.Equal(t, 0, result.ThingsKept)
	assert.Equal(t, 2, result.EdgesSevered)
}

// TestDeleteScopeRefusesStrandedTask exercises the cross-scope boundary refusal:
// deleting a scope that holds a live task's only plan-or-task child_of parent
// is rejected, atomically.
func TestDeleteScopeRefusesStrandedTask(t *testing.T) {
	_, conn := connForTest(t)

	plan, err := CreateThing(conn, CreateParams{
		Title:  "plan alpha",
		Type:   TypePlan,
		Scopes: []string{"project:alpha"},
	})
	require.NoError(t, err)
	task := mkTaskScoped(t, conn, "task beta", plan.ID, "project:beta")

	preview, err := DeleteScope(conn, "project:alpha", true)
	require.NoError(t, err)
	require.Len(t, preview.StrandedTasks, 1)
	assert.Equal(t, task.ID, preview.StrandedTasks[0].ID)
	assert.Equal(t, task.Title, preview.StrandedTasks[0].Title)

	before := scanInt(t, conn, `SELECT COUNT(*) FROM things`)

	_, err = DeleteScope(conn, "project:alpha", false)
	require.Error(t, err)
	var taskErr *TaskParentError
	require.True(t, errors.As(err, &taskErr))
	assert.Equal(t, "task_parent_required", taskErr.ErrorCode())
	assert.Len(t, taskErr.Tasks, 1)

	after := scanInt(t, conn, `SELECT COUNT(*) FROM things`)
	assert.Equal(t, before, after)
}

// TestDeleteScopeUnknownScope errors when the id matches no row.
func TestDeleteScopeUnknownScope(t *testing.T) {
	_, conn := connForTest(t)

	_, err := DeleteScope(conn, "project:missing", true)
	require.Error(t, err)
	var validationErr *ValidationError
	require.True(t, errors.As(err, &validationErr))
	assert.Equal(t, "scope", validationErr.Field)
}
