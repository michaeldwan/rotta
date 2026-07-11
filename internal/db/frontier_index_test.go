package db

import (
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

// BenchmarkAttachFrontierBulk_Scale (frontier_bench_test.go) measures that
// things_frontier's per-thing EXISTS subqueries stay flat as edges scale, but
// it is a Benchmark — mise run test never runs it — so nothing gates a future
// drop or reshape of idx_edges_target (migration 026, "a target_id-leading
// edges index for frontier reads"). This is a cheap, always-run Test standing
// in for that: it asserts the plan actually reaches idx_edges_target rather
// than falling back to a full scan of edges, so a regression here fails the
// normal test run instead of only showing up as a benchmark slowdown someone
// has to notice.
func TestFrontierQueriesUseTargetIndex(t *testing.T) {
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
	}
}
