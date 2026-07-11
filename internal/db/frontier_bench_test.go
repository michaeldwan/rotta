package db

import (
	"fmt"
	"path/filepath"
	"testing"

	"github.com/stretchr/testify/require"
	"zombiezen.com/go/sqlite"
)

// seedEdgeScale creates plain "relates_to" things and wires each into a
// handful of "relates_to" edges — enough edge rows to move the edges table's
// size without changing any thing's frontier. relates_to is not one of the
// frontier predicate's edge types, so the seeded edges add scan weight
// without perturbing the frontier value under test. Edges are inserted
// directly (bypassing CreateEdge's cycle/validation checks) purely for
// seeding speed; the schema and index used are identical to the real write
// path.
func seedEdgeScale(req *require.Assertions, conn *sqlite.Conn, edgeCount int) {
	nThings := edgeCount/4 + 2
	ids := make([]string, nThings)
	for i := range ids {
		th, err := CreateThing(conn, CreateParams{Title: fmt.Sprintf("scale-%d", i), Body: NewProseLiteral("x")})
		req.NoError(err)
		ids[i] = th.ID
	}
	req.NoError(WithTx(conn, func() error {
		stmt, err := conn.Prepare(`INSERT INTO edges (source_id, target_id, type, created_at, updated_at) VALUES (?, ?, 'relates_to', unixepoch('now') * 1000, 0)`)
		if err != nil {
			return err
		}
		defer stmt.Finalize()
		made := 0
		for i := 0; i < len(ids) && made < edgeCount; i++ {
			for j := 1; j <= 4 && made < edgeCount; j++ {
				src := ids[i]
				tgt := ids[(i+j)%len(ids)]
				if src == tgt {
					continue
				}
				stmt.BindText(1, src)
				stmt.BindText(2, tgt)
				if _, err := stmt.Step(); err != nil {
					return err
				}
				if err := stmt.Reset(); err != nil {
					return err
				}
				made++
			}
		}
		return nil
	}))
}

// BenchmarkAttachFrontierBulk_Scale is a throwaway timing check for
// g267gyd82rrvw662: it measures attachFrontierBulk's wall time over a fixed
// list of 50 target things at two edges-table sizes (~1.5k and ~13k rows), the
// scale the leaf's spec calls out, to confirm read latency stays flat rather
// than degrading with edge count now that idx_edges_target exists. Run
// explicitly with:
//
//	go test ./internal/db/ -run '^$' -bench BenchmarkAttachFrontierBulk_Scale -benchtime=50x
//
// It is a benchmark, not a Test, so `go test` (and `mise run test`) never runs
// it by default.
func BenchmarkAttachFrontierBulk_Scale(b *testing.B) {
	for _, edgeCount := range []int{1500, 13500} {
		b.Run(fmt.Sprintf("edges=%d", edgeCount), func(b *testing.B) {
			req := require.New(b)

			path := filepath.Join(b.TempDir(), "bench.db")
			db, err := Open(path)
			req.NoError(err)
			b.Cleanup(func() { db.Close() })
			conn, err := db.Conn(b.Context())
			req.NoError(err)
			b.Cleanup(func() { db.Put(conn) })

			seedEdgeScale(req, conn, edgeCount)

			// A fixed list of 50 target things whose frontier we actually attach —
			// mirrors a realistic list/tree page size, independent of edgeCount.
			targets := make([]Thing, 50)
			for i := range targets {
				th, err := CreateThing(conn, CreateParams{Title: fmt.Sprintf("target-%d", i), Body: NewProseLiteral("x"), Status: "planned", Goals: []GoalDeclaration{{Outcome: "o", Verification: "c"}}})
				req.NoError(err)
				req.Len(th.Goals, 1)
				_, err = CreateStamp(conn, th.Goals[0].ID, CreateStampParams{Verdict: VerdictApproved})
				req.NoError(err)
				th, err = GetThing(conn, th.ID)
				req.NoError(err)
				targets[i] = th
			}

			b.ResetTimer()
			for i := 0; i < b.N; i++ {
				req.NoError(attachFrontierBulk(conn, targets))
			}
		})
	}
}
