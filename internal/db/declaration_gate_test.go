package db

import (
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// A row that predates the declaration gate can rest in a gated status with no
// conditions — a shape the CLI can no longer create, so a raw INSERT models the
// legacy record. The gate fires on the mutation, not retroactively: an unrelated
// edit leaves the row alone, but touching a gated field (status/outcome/
// conditions) re-runs the gate against the still-empty declaration.
func TestUpdateGrandfathersLegacyUndeclaredRow(t *testing.T) {
	_, conn := connForTest(t)
	// Legacy planned row: carries an outcome but empty conditions — illegal under
	// the gate, grandfathered because it predates it.
	require.NoError(t, Exec(conn, `INSERT INTO things (id, title, body, status, type, outcome, conditions, created_at, updated_at, updated_by) VALUES ('legacy1', 'legacy', '', 'planned', 'work', 'ship it', '', 1000, 1000, 'x')`))

	// An unrelated edit (priority only) does not re-run the gate: the row stays
	// planned despite its empty conditions.
	p := 1
	_, _, err := UpdateThing(conn, "legacy1", UpdateParams{Priority: &p})
	require.NoError(t, err, "an unrelated edit must not retroactively trip the gate")
	assert.Equal(t, StatusPlanned, statusOf(t, conn, "legacy1"))

	// Touching a gated field (status) re-runs the gate, which rejects the still-
	// empty conditions and leaves the row unchanged.
	active := StatusActive
	_, _, err = UpdateThing(conn, "legacy1", UpdateParams{Status: &active})
	require.Error(t, err, "a transition within/into a gated status re-runs the gate")
	assert.Contains(t, err.Error(), "conditions")
	assert.Equal(t, StatusPlanned, statusOf(t, conn, "legacy1"), "the rejected transition left the row unchanged")
}
