package schema_test

import (
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/michaeldwan/things/internal/db"
	"github.com/michaeldwan/things/internal/schema"
)

// TestNewInputStatusEnumFromAccessor proves the reflected `new` input's
// status enum is sourced from db.ValidStatuses — not a second, hand-typed
// list that could drift from it — by asserting every value the accessor
// returns appears in the reflected enum, with no schema.go edit required to
// keep them in sync.
func TestNewInputStatusEnumFromAccessor(t *testing.T) {
	c, ok := schema.For("new")
	require.True(t, ok)

	props, ok := c.Input["properties"].(map[string]any)
	require.True(t, ok, "input schema missing properties")
	status, ok := props["status"].(map[string]any)
	require.True(t, ok, "input schema missing status property")
	enum, ok := status["enum"].([]any)
	require.True(t, ok, "status property missing enum")

	got := make(map[string]bool, len(enum))
	for _, v := range enum {
		got[v.(string)] = true
	}
	for _, v := range db.ValidStatuses() {
		assert.True(t, got[v], "db.ValidStatuses() value %q missing from reflected status enum", v)
	}
}

// TestNewInputCreatePathGates asserts the reflected `new` input schema's
// allOf carries both create-path gates: declaration (outcome+conditions
// required to enter a status in db.StatusesRequiringDeclaration) and
// terminal-message (message required to land a status in
// db.TerminalStatuses). These are the schema-owned gates used by create and by
// update's merged-document validation.
func TestNewInputCreatePathGates(t *testing.T) {
	c, ok := schema.For("new")
	require.True(t, ok)

	allOf, ok := c.Input["allOf"].([]any)
	require.True(t, ok, "input schema missing allOf")
	require.Len(t, allOf, 2, "expected exactly the declaration and terminal-message gates")

	var sawDeclaration, sawTerminal bool
	for _, clause := range allOf {
		m, ok := clause.(map[string]any)
		require.True(t, ok)
		ifClause, ok := m["if"].(map[string]any)
		require.True(t, ok, "gate missing if")
		ifProps, ok := ifClause["properties"].(map[string]any)
		require.True(t, ok, "gate if missing properties")
		statusEnum, ok := ifProps["status"].(map[string]any)["enum"].([]any)
		require.True(t, ok, "gate if.properties.status missing enum")

		thenClause, ok := m["then"].(map[string]any)
		require.True(t, ok, "gate missing then")
		thenRequired, ok := thenClause["required"].([]any)
		require.True(t, ok, "gate then missing required")

		switch {
		case containsAll(statusEnum, db.StatusesRequiringDeclaration()) && containsAny(thenRequired, "outcome"):
			sawDeclaration = true
			assert.Contains(t, thenRequired, "conditions")
		case containsAll(statusEnum, db.TerminalStatuses()) && containsAny(thenRequired, "message"):
			sawTerminal = true
		}
	}
	assert.True(t, sawDeclaration, "declaration gate (outcome+conditions required) not found in allOf")
	assert.True(t, sawTerminal, "terminal-message gate (message required) not found in allOf")
}

func containsAll(enum []any, vals []string) bool {
	set := make(map[string]bool, len(enum))
	for _, v := range enum {
		set[v.(string)] = true
	}
	for _, v := range vals {
		if !set[v] {
			return false
		}
	}
	return true
}

func containsAny(vals []any, want string) bool {
	for _, v := range vals {
		if v == want {
			return true
		}
	}
	return false
}
