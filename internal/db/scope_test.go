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
	_, _, err := DeleteThing(conn, gone.ID, false)
	require.NoError(t, err)

	scopes, err := DistinctScopes(conn)
	require.NoError(t, err)
	// project:a once (deduped), project:b once (unrolled from the multi-value
	// array), sorted ascending; project:z absent because its only thing is deleted.
	assert.Equal(t, []string{"project:a", "project:b"}, scopes)
}
