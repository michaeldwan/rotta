package db

import (
	"strings"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// TestScopeMatchSQL pins the predicate builder directly. Its end-to-end matching
// behaviour (any-of, union, json_each unrolling) is covered by
// TestListThingsScopeFilter; this guards the rendered SQL shape itself —
// placeholder count, idExpr substitution, and soft-delete exclusion.
func TestScopeMatchSQL(t *testing.T) {
	// Single value: exactly one placeholder, idExpr embedded, deleted rows excluded.
	got := scopeMatchSQL("t.id", 1)
	assert.Contains(t, got, "sp.thing_id = t.id")
	assert.Contains(t, got, "je.value IN (?)")
	assert.Contains(t, got, "sp.deleted_at IS NULL")
	assert.Equal(t, 1, strings.Count(got, "?"))

	// Multiple values: comma-separated placeholders with no trailing comma.
	got3 := scopeMatchSQL("things_live.id", 3)
	assert.Contains(t, got3, "sp.thing_id = things_live.id")
	assert.Contains(t, got3, "je.value IN (?, ?, ?)")
	assert.Equal(t, 3, strings.Count(got3, "?"))
	assert.NotContains(t, got3, "?, )", "no dangling placeholder comma")

	// Zero values: must not panic and must return a never-true predicate.
	got0 := scopeMatchSQL("t.id", 0)
	assert.Equal(t, "0", got0, "n==0 returns never-true predicate without panicking")
}

// TestDistinctScopes pins the three behaviors DistinctScopes promises: json_each
// unrolls a multi-value scope array (both values appear), DISTINCT collapses a
// value two things share, and the sort is by value ascending. A soft-deleted
// thing's scope is excluded (things_live join).
func TestDistinctScopes(t *testing.T) {
	_, conn := connForTest(t)

	// A thing in two projects, a second thing sharing one of them (dup), and a
	// third whose scope ("z") only exists on a thing we then delete.
	mkThingWithProps(t, conn, "multi", map[string]string{"scope": `["proj/b","proj/a"]`})
	mkThingWithProps(t, conn, "dup", map[string]string{"scope": `["proj/a"]`})
	gone := mkThingWithProps(t, conn, "gone", map[string]string{"scope": `["proj/z"]`})
	_, err := DeleteThing(conn, gone.ID)
	require.NoError(t, err)

	scopes, err := DistinctScopes(conn)
	require.NoError(t, err)
	// proj/a once (deduped), proj/b once (unrolled from the multi-value array),
	// sorted ascending; proj/z absent because its only thing is deleted.
	assert.Equal(t, []string{"proj/a", "proj/b"}, scopes)
}
