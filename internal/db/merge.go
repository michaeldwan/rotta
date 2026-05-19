package db

import (
	"context"
	"fmt"

	"zombiezen.com/go/sqlite"
	"zombiezen.com/go/sqlite/sqlitex"
)

// MergeStats summarizes what Merge did, per table. Inserted+Updated+
// DeletedMarked+Unchanged equals the number of rows the remote contributed.
type MergeStats struct {
	Things     TableStats `json:"things"`
	Properties TableStats `json:"properties"`
	Edges      TableStats `json:"edges"`
}

// TableStats breaks down a per-table merge outcome.
type TableStats struct {
	Inserted      int `json:"inserted"`       // remote row missing locally
	Updated       int `json:"updated"`        // remote wins; remote live
	DeletedMarked int `json:"deleted_marked"` // remote wins; remote tombstoned
	Unchanged     int `json:"unchanged"`      // local wins or rows identical
}

// Merge reconciles a remote snapshot into the local DB.
//
// All conflict resolution is encoded here, not in the engine. Per docs/sync.md:
//   - things: LWW on (updated_at, updated_by) for the whole row.
//   - properties: per-key LWW on MAX(updated_at, COALESCE(deleted_at, 0)),
//     (updated_by) tiebreak.
//   - edges: same as properties.
//
// The whole merge runs in a single write transaction. ATTACH'ing the snapshot
// requires a dedicated connection, so we acquire one from the pool here.
func Merge(ctx context.Context, db *DB, snapshotPath string, actorID string) (MergeStats, error) {
	_ = actorID // reserved for stamping merge-time side effects

	conn, err := db.Conn(ctx)
	if err != nil {
		return MergeStats{}, err
	}
	defer db.Put(conn)

	if err := sqlitex.ExecuteTransient(conn,
		fmt.Sprintf("ATTACH DATABASE %s AS remote", quoteLiteral(snapshotPath)), nil); err != nil {
		return MergeStats{}, fmt.Errorf("merge: attach snapshot: %w", err)
	}
	defer func() {
		_ = sqlitex.ExecuteTransient(conn, "DETACH DATABASE remote", nil)
	}()

	var stats MergeStats
	err = WithTx(conn, func() error {
		var err error
		if stats.Things, err = mergeThings(conn); err != nil {
			return err
		}
		if stats.Properties, err = mergeProperties(conn); err != nil {
			return err
		}
		if stats.Edges, err = mergeEdges(conn); err != nil {
			return err
		}
		return nil
	})
	if err != nil {
		return MergeStats{}, fmt.Errorf("merge: %w", err)
	}
	return stats, nil
}

// quoteLiteral wraps a string in single quotes, doubling embedded quotes. Used
// for ATTACH where the path must be a SQL literal (parameter binding isn't
// allowed in ATTACH).
func quoteLiteral(s string) string {
	out := make([]byte, 0, len(s)+2)
	out = append(out, '\'')
	for i := 0; i < len(s); i++ {
		if s[i] == '\'' {
			out = append(out, '\'', '\'')
		} else {
			out = append(out, s[i])
		}
	}
	out = append(out, '\'')
	return string(out)
}

// thingsWinPredicate is reused for both the count and the upsert SELECT.
// l.* is the local row; r.* is the remote row.
const thingsWinPredicate = `
  l.id IS NULL
  OR r.updated_at > l.updated_at
  OR (r.updated_at = l.updated_at AND r.updated_by > l.updated_by)`

func mergeThings(conn *sqlite.Conn) (TableStats, error) {
	var stats TableStats
	countQ := `
		SELECT
		  SUM(CASE WHEN l.id IS NULL THEN 1 ELSE 0 END)                                                                       AS inserted,
		  SUM(CASE WHEN l.id IS NOT NULL
		           AND (r.updated_at > l.updated_at OR (r.updated_at = l.updated_at AND r.updated_by > l.updated_by))
		      THEN 1 ELSE 0 END)                                                                                              AS updated,
		  SUM(CASE WHEN l.id IS NOT NULL
		           AND NOT (r.updated_at > l.updated_at OR (r.updated_at = l.updated_at AND r.updated_by > l.updated_by))
		      THEN 1 ELSE 0 END)                                                                                              AS unchanged
		FROM remote.things r
		LEFT JOIN main.things l ON l.id = r.id`
	if err := QueryRow(conn, countQ, func(stmt *sqlite.Stmt) error {
		stats.Inserted = int(stmt.ColumnInt64(0))
		stats.Updated = int(stmt.ColumnInt64(1))
		stats.Unchanged = int(stmt.ColumnInt64(2))
		return nil
	}); err != nil {
		return stats, fmt.Errorf("count things: %w", err)
	}

	upsert := `
		INSERT INTO main.things (id, title, body, status, type, created_at, updated_at, updated_by)
		SELECT r.id, r.title, r.body, r.status, r.type, r.created_at, r.updated_at, r.updated_by
		FROM remote.things r
		LEFT JOIN main.things l ON l.id = r.id
		WHERE ` + thingsWinPredicate + `
		ON CONFLICT(id) DO UPDATE SET
		  title = excluded.title,
		  body = excluded.body,
		  status = excluded.status,
		  type = excluded.type,
		  created_at = excluded.created_at,
		  updated_at = excluded.updated_at,
		  updated_by = excluded.updated_by`
	if err := Exec(conn, upsert); err != nil {
		return stats, fmt.Errorf("upsert things: %w", err)
	}
	return stats, nil
}

func mergeProperties(conn *sqlite.Conn) (TableStats, error) {
	const join = "LEFT JOIN main.properties l ON l.thing_id = r.thing_id AND l.key = r.key"
	const winPred = `
	  l.thing_id IS NULL
	  OR MAX(r.updated_at, COALESCE(r.deleted_at, 0)) > MAX(l.updated_at, COALESCE(l.deleted_at, 0))
	  OR (MAX(r.updated_at, COALESCE(r.deleted_at, 0)) = MAX(l.updated_at, COALESCE(l.deleted_at, 0))
	      AND r.updated_by > l.updated_by)`

	stats, err := countTombstoneAware(conn, "remote.properties r "+join, "l.thing_id", winPred)
	if err != nil {
		return stats, fmt.Errorf("count properties: %w", err)
	}

	upsert := `
		INSERT INTO main.properties (thing_id, key, value, updated_at, updated_by, deleted_at, deleted_by)
		SELECT r.thing_id, r.key, r.value, r.updated_at, r.updated_by, r.deleted_at, r.deleted_by
		FROM remote.properties r
		` + join + `
		WHERE ` + winPred + `
		ON CONFLICT(thing_id, key) DO UPDATE SET
		  value = excluded.value,
		  updated_at = excluded.updated_at,
		  updated_by = excluded.updated_by,
		  deleted_at = excluded.deleted_at,
		  deleted_by = excluded.deleted_by`
	if err := Exec(conn, upsert); err != nil {
		return stats, fmt.Errorf("upsert properties: %w", err)
	}
	return stats, nil
}

func mergeEdges(conn *sqlite.Conn) (TableStats, error) {
	const join = "LEFT JOIN main.edges l ON l.source_id = r.source_id AND l.target_id = r.target_id AND l.type = r.type"
	const winPred = `
	  l.source_id IS NULL
	  OR MAX(r.updated_at, COALESCE(r.deleted_at, 0)) > MAX(l.updated_at, COALESCE(l.deleted_at, 0))
	  OR (MAX(r.updated_at, COALESCE(r.deleted_at, 0)) = MAX(l.updated_at, COALESCE(l.deleted_at, 0))
	      AND r.updated_by > l.updated_by)`

	stats, err := countTombstoneAware(conn, "remote.edges r "+join, "l.source_id", winPred)
	if err != nil {
		return stats, fmt.Errorf("count edges: %w", err)
	}

	upsert := `
		INSERT INTO main.edges (source_id, target_id, type, reason, created_at, created_by,
		                        updated_at, updated_by, deleted_at, deleted_by)
		SELECT r.source_id, r.target_id, r.type, r.reason, r.created_at, r.created_by,
		       r.updated_at, r.updated_by, r.deleted_at, r.deleted_by
		FROM remote.edges r
		` + join + `
		WHERE ` + winPred + `
		ON CONFLICT(source_id, target_id, type) DO UPDATE SET
		  reason = excluded.reason,
		  updated_at = excluded.updated_at,
		  updated_by = excluded.updated_by,
		  deleted_at = excluded.deleted_at,
		  deleted_by = excluded.deleted_by`
	if err := Exec(conn, upsert); err != nil {
		return stats, fmt.Errorf("upsert edges: %w", err)
	}
	return stats, nil
}

// countTombstoneAware splits remote rows into inserted / updated /
// deletedMarked / unchanged for tables that carry deleted_at. localKey is the
// fully-qualified local PK column used to detect presence (e.g. "l.thing_id").
func countTombstoneAware(conn *sqlite.Conn, from string, localKey string, winPred string) (TableStats, error) {
	var stats TableStats
	q := fmt.Sprintf(`
		SELECT
		  SUM(CASE WHEN %[1]s IS NULL THEN 1 ELSE 0 END) AS inserted,
		  SUM(CASE WHEN %[1]s IS NOT NULL
		           AND (%[2]s)
		           AND r.deleted_at IS NULL
		      THEN 1 ELSE 0 END) AS updated,
		  SUM(CASE WHEN %[1]s IS NOT NULL
		           AND (%[2]s)
		           AND r.deleted_at IS NOT NULL
		      THEN 1 ELSE 0 END) AS deleted_marked,
		  SUM(CASE WHEN %[1]s IS NOT NULL
		           AND NOT (%[2]s)
		      THEN 1 ELSE 0 END) AS unchanged
		FROM %[3]s`, localKey, winPred, from)
	err := QueryRow(conn, q, func(stmt *sqlite.Stmt) error {
		stats.Inserted = int(stmt.ColumnInt64(0))
		stats.Updated = int(stmt.ColumnInt64(1))
		stats.DeletedMarked = int(stmt.ColumnInt64(2))
		stats.Unchanged = int(stmt.ColumnInt64(3))
		return nil
	})
	return stats, err
}
