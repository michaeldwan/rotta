package db

import (
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"zombiezen.com/go/sqlite"
)

// TestDerivedViewsLiveInTempSchemaOnly pins where the eight views live after
// migration 045: the five derived ones only in the temp schema each connection
// builds at init, the three *_live ones only in the persistent schema. Nothing
// requires that last part any more — see views.go for why the *_live three are
// persistent by inertia since 048 — but a view drifting between schemas is a
// behavior change, so the split is pinned either way.
func TestDerivedViewsLiveInTempSchemaOnly(t *testing.T) {
	_, conn := connForTest(t)

	assert.Equal(t, []string{"claims_live", "edges_live", "things_live"},
		viewNames(t, conn, "main"))
	assert.Equal(t,
		[]string{"ancestor_blockers", "frontier_reasons", "goals_current", "things_frontier", "unapproved_ancestors"},
		viewNames(t, conn, "temp"))
}

// viewNames lists the views in one attached schema, sorted by name.
func viewNames(t *testing.T, conn *sqlite.Conn, schema string) []string {
	t.Helper()
	var out []string
	require.NoError(t, Query(conn,
		"SELECT name FROM "+schema+".sqlite_master WHERE type = 'view' ORDER BY name",
		func(stmt *sqlite.Stmt) error {
			out = append(out, stmt.ColumnText(0))
			return nil
		}))
	return out
}
