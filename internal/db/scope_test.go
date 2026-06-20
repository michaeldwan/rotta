package db

import (
	"strings"
	"testing"

	"github.com/stretchr/testify/assert"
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
