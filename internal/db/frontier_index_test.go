package db

import (
	"fmt"
	"strings"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"zombiezen.com/go/sqlite"
)

// explainQueryPlan runs EXPLAIN QUERY PLAN over query and returns the "detail"
// column of every row, one line per step of the plan.
func explainQueryPlan(t *testing.T, conn *sqlite.Conn, query string) []string {
	t.Helper()
	var lines []string
	require.NoError(t, Query(conn, "EXPLAIN QUERY PLAN "+query, func(stmt *sqlite.Stmt) error {
		lines = append(lines, stmt.ColumnText(3))
		return nil
	}))
	return lines
}

// Frontier reads probe child/blocker edges by target_id. The observation walk
// is correlated to each requested parent and follows child edges in the same
// direction. These lookups must keep using the target index rather than
// degrading to a full edge scan. This cheap, always-run test holds
// attachFrontierBulk and the observation walk to those plans.
func TestFrontierQueriesUseEdgeIndexes(t *testing.T) {
	_, conn := connForTest(t)

	// The two queries attachFrontierBulk actually issues (frontier.go): the
	// per-thing frontier value, and the blocked-reason rows behind it.
	queries := []string{
		"SELECT id, frontier FROM things_frontier WHERE id IN ('a', 'b')",
		"SELECT thing_id, type, source_id FROM frontier_reasons WHERE thing_id IN ('a', 'b')",
	}
	for _, q := range queries {
		plan := strings.Join(explainQueryPlan(t, conn, q), "\n")
		assert.Contains(t, plan, "USING INDEX idx_edges_target",
			"expected %q to hit idx_edges_target, not scan edges", q)
		assert.NotContains(t, plan, "SCAN edges",
			"a bare SCAN of edges for %q means idx_edges_target stopped being used", q)
		assert.NotContains(t, plan, "SEARCH edges USING AUTOMATIC PARTIAL COVERING INDEX",
			"the correlated observation walk for %q must probe idx_edges_target", q)
	}

	// Every observation walk must sit inside a correlated subquery, so it starts
	// from the requested thing's own children instead of materializing
	// observation paths across the whole graph. frontier_reasons runs one walk
	// per branch that uses one, so this checks each occurrence rather than the
	// first: open_descendant is the last branch in the file, and a
	// first-occurrence check is already satisfied by an earlier branch.
	for _, q := range queries {
		lines := explainQueryPlan(t, conn, q)
		walks := 0
		for i, line := range lines {
			if !strings.Contains(line, "MATERIALIZE candidates") {
				continue
			}
			walks++
			require.Positive(t, i, "plan for %q opens with the walk, so nothing correlates it", q)
			assert.Containsf(t, lines[i-1], "CORRELATED",
				"observation walk %d in %q is materialized outside a correlated subquery", walks, q)
		}
		assert.Positive(t, walks, "expected at least one observation walk in %q", q)
	}
}

// TestFrontierScopesLongObservationWalkToRequestedParent proves the observation
// bridge is derived from the requested parent. The query-plan assertion prevents
// the committed-child walk from returning as a graph-wide recursive view.
func TestFrontierScopesLongObservationWalkToRequestedParent(t *testing.T) {
	_, conn := connForTest(t)

	target := mkReady(t, conn, "target")
	parentID := target.ID
	const depth = 128
	for i := range depth {
		observation := mkObservation(t, conn, fmt.Sprintf("observation %03d", i))
		link(t, conn, observation.ID, parentID, EdgeTypeChildOf)
		parentID = observation.ID
	}
	endpoint := mkPlan(t, conn, "committed endpoint", "endpoint body")
	link(t, conn, endpoint.ID, parentID, EdgeTypeChildOf)

	got, err := GetThing(conn, target.ID)
	require.NoError(t, err)
	assert.Equal(t, FrontierBlocked, got.Frontier)
	assert.Contains(t, got.FrontierReasons,
		FrontierReason{Type: FrontierReasonOpenChild, ThingID: endpoint.ID})

	unrelated := mkReady(t, conn, "unrelated lookup")
	unrelated, err = GetThing(conn, unrelated.ID)
	require.NoError(t, err)
	assert.Equal(t, FrontierReady, unrelated.Frontier)

	plan := strings.Join(explainQueryPlan(t, conn,
		"SELECT thing_id, type, source_id FROM frontier_reasons WHERE thing_id = '"+unrelated.ID+"'"), "\n")
	correlated := strings.Index(plan, "CORRELATED")
	walk := strings.Index(plan, "MATERIALIZE candidates")
	assert.GreaterOrEqual(t, correlated, 0, "the observation walk must be correlated")
	assert.Greater(t, walk, correlated,
		"the recursive candidates must be materialized inside the requested thing's subquery")
	assert.NotContains(t, plan, "SEARCH edges USING AUTOMATIC PARTIAL COVERING INDEX",
		"the recursive reason walk must probe child edges by target_id")
	assert.Equal(t, TargetSchemaVersion(), int(scanInt(t, conn, "PRAGMA user_version")))
}
