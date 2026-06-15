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
	Comments   TableStats `json:"comments"`
	Changes    TableStats `json:"changes"`
	Facets     TableStats `json:"facets"`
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
// PRECONDITION: the snapshot must be schema-compatible with this binary. Merge
// is a DB↔DB row reconciliation — by the time it runs, the wire `schema_version`
// (which lives in meta.json, not in the snapshot DB) is gone, so Merge cannot
// re-check it and does NOT validate status/type values. The cross-version gate
// is enforced upstream in git.Engine.Pull (checkSchemaVersion), which refuses an
// off-version remote before its rows are ever imported into a snapshot DB. Any
// future caller that builds a snapshot from an untrusted or off-version source
// MUST gate it the same way before calling Merge, or retired enum values merge
// straight in via the raw upsert below.
//
// All conflict resolution is encoded here, not in the engine. Per docs/sync.md:
//   - things: LWW on (updated_at, updated_by) for the whole row.
//   - properties: per-key LWW on MAX(updated_at, COALESCE(deleted_at, 0)),
//     (updated_by) tiebreak.
//   - edges: same as properties.
//   - comments: same tombstone-aware LWW as properties, keyed on the single id
//     PK (timestamps stored as TEXT, so CAST to INTEGER for the comparison).
//   - facets: same tombstone-aware LWW, keyed on key.
//   - changes: append-only, insert-if-missing by id (never overwrite).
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
		if stats.Comments, err = mergeComments(conn); err != nil {
			return err
		}
		if stats.Changes, err = mergeChanges(conn); err != nil {
			return err
		}
		if stats.Facets, err = mergeFacets(conn); err != nil {
			return err
		}
		return nil
	})
	if err != nil {
		return MergeStats{}, fmt.Errorf("merge: %w", err)
	}
	return stats, nil
}

// PushDelta describes what local has that the parent commit's snapshot didn't.
// Outcome semantics match MergeStats; the count direction is flipped (main wins
// vs parent, instead of remote wins vs main).
func PushDelta(ctx context.Context, db *DB, parentSnapshotPath string) (MergeStats, error) {
	conn, err := db.Conn(ctx)
	if err != nil {
		return MergeStats{}, err
	}
	defer db.Put(conn)

	if err := sqlitex.ExecuteTransient(conn,
		fmt.Sprintf("ATTACH DATABASE %s AS parent", quoteLiteral(parentSnapshotPath)), nil); err != nil {
		return MergeStats{}, fmt.Errorf("push delta: attach parent: %w", err)
	}
	defer func() {
		_ = sqlitex.ExecuteTransient(conn, "DETACH DATABASE parent", nil)
	}()

	var stats MergeStats
	if stats.Things, err = deltaThings(conn); err != nil {
		return MergeStats{}, fmt.Errorf("push delta: %w", err)
	}
	if stats.Properties, err = deltaProperties(conn); err != nil {
		return MergeStats{}, fmt.Errorf("push delta: %w", err)
	}
	if stats.Edges, err = deltaEdges(conn); err != nil {
		return MergeStats{}, fmt.Errorf("push delta: %w", err)
	}
	if stats.Comments, err = deltaComments(conn); err != nil {
		return MergeStats{}, fmt.Errorf("push delta: %w", err)
	}
	if stats.Changes, err = deltaChanges(conn); err != nil {
		return MergeStats{}, fmt.Errorf("push delta: %w", err)
	}
	if stats.Facets, err = deltaFacets(conn); err != nil {
		return MergeStats{}, fmt.Errorf("push delta: %w", err)
	}
	return stats, nil
}

func deltaThings(conn *sqlite.Conn) (TableStats, error) {
	var stats TableStats
	q := `
		SELECT
		  SUM(CASE WHEN p.id IS NULL THEN 1 ELSE 0 END)                                                                       AS inserted,
		  SUM(CASE WHEN p.id IS NOT NULL
		           AND (l.updated_at > p.updated_at OR (l.updated_at = p.updated_at AND l.updated_by > p.updated_by))
		      THEN 1 ELSE 0 END)                                                                                              AS updated,
		  SUM(CASE WHEN p.id IS NOT NULL
		           AND NOT (l.updated_at > p.updated_at OR (l.updated_at = p.updated_at AND l.updated_by > p.updated_by))
		      THEN 1 ELSE 0 END)                                                                                              AS unchanged
		FROM main.things l
		LEFT JOIN parent.things p ON p.id = l.id`
	if err := QueryRow(conn, q, func(stmt *sqlite.Stmt) error {
		stats.Inserted = int(stmt.ColumnInt64(0))
		stats.Updated = int(stmt.ColumnInt64(1))
		stats.Unchanged = int(stmt.ColumnInt64(2))
		return nil
	}); err != nil {
		return stats, fmt.Errorf("count things: %w", err)
	}
	return stats, nil
}

func deltaProperties(conn *sqlite.Conn) (TableStats, error) {
	const join = "LEFT JOIN parent.properties p ON p.thing_id = l.thing_id AND p.key = l.key"
	const winPred = `
	  p.thing_id IS NULL
	  OR MAX(l.updated_at, COALESCE(l.deleted_at, 0)) > MAX(p.updated_at, COALESCE(p.deleted_at, 0))
	  OR (MAX(l.updated_at, COALESCE(l.deleted_at, 0)) = MAX(p.updated_at, COALESCE(p.deleted_at, 0))
	      AND l.updated_by > p.updated_by)`
	stats, err := countTombstoneAware(conn, "main.properties l "+join, "p.thing_id", "l.deleted_at", winPred)
	if err != nil {
		return stats, fmt.Errorf("count properties: %w", err)
	}
	return stats, nil
}

// deltaComments mirrors deltaProperties for the standalone comments table: a
// single-id PK with tombstone-aware LWW. Timestamps are INTEGER epoch-ms like
// every other LWW table, so the MAX/compare is direct — no CAST.
func deltaComments(conn *sqlite.Conn) (TableStats, error) {
	const join = "LEFT JOIN parent.comments p ON p.id = l.id"
	const winPred = `
	  p.id IS NULL
	  OR MAX(l.updated_at, COALESCE(l.deleted_at, 0)) > MAX(p.updated_at, COALESCE(p.deleted_at, 0))
	  OR (MAX(l.updated_at, COALESCE(l.deleted_at, 0)) = MAX(p.updated_at, COALESCE(p.deleted_at, 0))
	      AND l.updated_by > p.updated_by)`
	stats, err := countTombstoneAware(conn, "main.comments l "+join, "p.id", "l.deleted_at", winPred)
	if err != nil {
		return stats, fmt.Errorf("count comments: %w", err)
	}
	return stats, nil
}

func deltaChanges(conn *sqlite.Conn) (TableStats, error) {
	var stats TableStats
	q := `
		SELECT
		  SUM(CASE WHEN p.id IS NULL THEN 1 ELSE 0 END)     AS inserted,
		  SUM(CASE WHEN p.id IS NOT NULL THEN 1 ELSE 0 END) AS unchanged
		FROM main.changes l
		LEFT JOIN parent.changes p ON p.id = l.id`
	if err := QueryRow(conn, q, func(stmt *sqlite.Stmt) error {
		stats.Inserted = int(stmt.ColumnInt64(0))
		stats.Unchanged = int(stmt.ColumnInt64(1))
		return nil
	}); err != nil {
		return stats, fmt.Errorf("count changes: %w", err)
	}
	return stats, nil
}

func deltaFacets(conn *sqlite.Conn) (TableStats, error) {
	const join = "LEFT JOIN parent.facets p ON p.key = l.key"
	const winPred = `
	  p.key IS NULL
	  OR MAX(l.updated_at, COALESCE(l.deleted_at, 0)) > MAX(p.updated_at, COALESCE(p.deleted_at, 0))
	  OR (MAX(l.updated_at, COALESCE(l.deleted_at, 0)) = MAX(p.updated_at, COALESCE(p.deleted_at, 0))
	      AND l.updated_by > p.updated_by)`
	stats, err := countTombstoneAware(conn, "main.facets l "+join, "p.key", "l.deleted_at", winPred)
	if err != nil {
		return stats, fmt.Errorf("count facets: %w", err)
	}
	return stats, nil
}

func deltaEdges(conn *sqlite.Conn) (TableStats, error) {
	const join = "LEFT JOIN parent.edges p ON p.source_id = l.source_id AND p.target_id = l.target_id AND p.type = l.type"
	const winPred = `
	  p.source_id IS NULL
	  OR MAX(l.updated_at, COALESCE(l.deleted_at, 0)) > MAX(p.updated_at, COALESCE(p.deleted_at, 0))
	  OR (MAX(l.updated_at, COALESCE(l.deleted_at, 0)) = MAX(p.updated_at, COALESCE(p.deleted_at, 0))
	      AND l.updated_by > p.updated_by)`
	stats, err := countTombstoneAware(conn, "main.edges l "+join, "p.source_id", "l.deleted_at", winPred)
	if err != nil {
		return stats, fmt.Errorf("count edges: %w", err)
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
		INSERT INTO main.things (id, title, body, status, type, subtype, created_at, updated_at, updated_by, outcome, conditions)
		SELECT r.id, r.title, r.body, r.status, r.type, r.subtype, r.created_at, r.updated_at, r.updated_by, r.outcome, r.conditions
		FROM remote.things r
		LEFT JOIN main.things l ON l.id = r.id
		WHERE ` + thingsWinPredicate + `
		ON CONFLICT(id) DO UPDATE SET
		  title = excluded.title,
		  body = excluded.body,
		  status = excluded.status,
		  type = excluded.type,
		  subtype = excluded.subtype,
		  created_at = excluded.created_at,
		  updated_at = excluded.updated_at,
		  updated_by = excluded.updated_by,
		  outcome = excluded.outcome,
		  conditions = excluded.conditions`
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

	stats, err := countTombstoneAware(conn, "remote.properties r "+join, "l.thing_id", "r.deleted_at", winPred)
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

	stats, err := countTombstoneAware(conn, "remote.edges r "+join, "l.source_id", "r.deleted_at", winPred)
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

// mergeComments merges the standalone comments table with the same tombstone-
// aware LWW rule as properties/edges, keyed on the single id PK. Timestamps are
// INTEGER epoch-ms, so the numeric MAX/compare is direct — a retraction
// (deleted_at set, later than updated_at) wins by LWW and propagates as a
// tombstone. The retraction path is forward-compat scaffolding: comments are
// not editable yet (no UpdateComment/RetractComment surface), so today every
// live comment has deleted_at NULL and updated_at == created_at.
func mergeComments(conn *sqlite.Conn) (TableStats, error) {
	const join = "LEFT JOIN main.comments l ON l.id = r.id"
	const winPred = `
	  l.id IS NULL
	  OR MAX(r.updated_at, COALESCE(r.deleted_at, 0)) > MAX(l.updated_at, COALESCE(l.deleted_at, 0))
	  OR (MAX(r.updated_at, COALESCE(r.deleted_at, 0)) = MAX(l.updated_at, COALESCE(l.deleted_at, 0))
	      AND r.updated_by > l.updated_by)`

	stats, err := countTombstoneAware(conn, "remote.comments r "+join, "l.id", "r.deleted_at", winPred)
	if err != nil {
		return stats, fmt.Errorf("count comments: %w", err)
	}

	upsert := `
		INSERT INTO main.comments (id, thing_id, title, body, scope, created_at, created_by, session, updated_at, updated_by, deleted_at)
		SELECT r.id, r.thing_id, r.title, r.body, r.scope, r.created_at, r.created_by, r.session, r.updated_at, r.updated_by, r.deleted_at
		FROM remote.comments r
		` + join + `
		WHERE ` + winPred + `
		ON CONFLICT(id) DO UPDATE SET
		  thing_id = excluded.thing_id,
		  title = excluded.title,
		  body = excluded.body,
		  scope = excluded.scope,
		  created_at = excluded.created_at,
		  created_by = excluded.created_by,
		  session = excluded.session,
		  updated_at = excluded.updated_at,
		  updated_by = excluded.updated_by,
		  deleted_at = excluded.deleted_at`
	if err := Exec(conn, upsert); err != nil {
		return stats, fmt.Errorf("upsert comments: %w", err)
	}
	return stats, nil
}

// mergeChanges merges the append-only audit. Changes are immutable: insert
// rows whose ID isn't present locally, no-op otherwise. The Inserted /
// Unchanged stats are the only meaningful outcomes; Updated and DeletedMarked
// stay zero.
func mergeChanges(conn *sqlite.Conn) (TableStats, error) {
	var stats TableStats
	countQ := `
		SELECT
		  SUM(CASE WHEN l.id IS NULL THEN 1 ELSE 0 END)     AS inserted,
		  SUM(CASE WHEN l.id IS NOT NULL THEN 1 ELSE 0 END) AS unchanged
		FROM remote.changes r
		LEFT JOIN main.changes l ON l.id = r.id`
	if err := QueryRow(conn, countQ, func(stmt *sqlite.Stmt) error {
		stats.Inserted = int(stmt.ColumnInt64(0))
		stats.Unchanged = int(stmt.ColumnInt64(1))
		return nil
	}); err != nil {
		return stats, fmt.Errorf("count changes: %w", err)
	}

	insert := `
		INSERT INTO main.changes
		  (id, subject_kind, thing_id, edge_source_id, edge_target_id, edge_type,
		   actor, op, diff, message, context, created_at)
		SELECT r.id, r.subject_kind, r.thing_id, r.edge_source_id, r.edge_target_id, r.edge_type,
		       r.actor, r.op, r.diff, r.message, r.context, r.created_at
		FROM remote.changes r
		LEFT JOIN main.changes l ON l.id = r.id
		WHERE l.id IS NULL`
	if err := Exec(conn, insert); err != nil {
		return stats, fmt.Errorf("insert changes: %w", err)
	}
	return stats, nil
}

// mergeFacets merges facet declarations with the same LWW rule as edges/
// properties: max(updated_at, deleted_at), actor tiebreak.
func mergeFacets(conn *sqlite.Conn) (TableStats, error) {
	const join = "LEFT JOIN main.facets l ON l.key = r.key"
	const winPred = `
	  l.key IS NULL
	  OR MAX(r.updated_at, COALESCE(r.deleted_at, 0)) > MAX(l.updated_at, COALESCE(l.deleted_at, 0))
	  OR (MAX(r.updated_at, COALESCE(r.deleted_at, 0)) = MAX(l.updated_at, COALESCE(l.deleted_at, 0))
	      AND r.updated_by > l.updated_by)`

	stats, err := countTombstoneAware(conn, "remote.facets r "+join, "l.key", "r.deleted_at", winPred)
	if err != nil {
		return stats, fmt.Errorf("count facets: %w", err)
	}

	upsert := `
		INSERT INTO main.facets (key, multi_value, auto_populate, created_at, updated_at, updated_by, deleted_at, deleted_by)
		SELECT r.key, r.multi_value, r.auto_populate, r.created_at, r.updated_at, r.updated_by, r.deleted_at, r.deleted_by
		FROM remote.facets r
		` + join + `
		WHERE ` + winPred + `
		ON CONFLICT(key) DO UPDATE SET
		  multi_value   = excluded.multi_value,
		  auto_populate = excluded.auto_populate,
		  updated_at    = excluded.updated_at,
		  updated_by    = excluded.updated_by,
		  deleted_at    = excluded.deleted_at,
		  deleted_by    = excluded.deleted_by`
	if err := Exec(conn, upsert); err != nil {
		return stats, fmt.Errorf("upsert facets: %w", err)
	}
	return stats, nil
}

// countTombstoneAware splits rows into inserted / updated / deletedMarked /
// unchanged for tables that carry deleted_at. presenceKey is the losing-side PK
// column used to detect missing rows (e.g. "l.thing_id" in the merge direction,
// "p.thing_id" in the delta direction). liveCol is the winning-side deleted_at
// column used to classify wins as live vs tombstoned (e.g. "r.deleted_at" /
// "l.deleted_at").
func countTombstoneAware(conn *sqlite.Conn, from, presenceKey, liveCol, winPred string) (TableStats, error) {
	var stats TableStats
	q := fmt.Sprintf(`
		SELECT
		  SUM(CASE WHEN %[1]s IS NULL THEN 1 ELSE 0 END) AS inserted,
		  SUM(CASE WHEN %[1]s IS NOT NULL
		           AND (%[2]s)
		           AND %[3]s IS NULL
		      THEN 1 ELSE 0 END) AS updated,
		  SUM(CASE WHEN %[1]s IS NOT NULL
		           AND (%[2]s)
		           AND %[3]s IS NOT NULL
		      THEN 1 ELSE 0 END) AS deleted_marked,
		  SUM(CASE WHEN %[1]s IS NOT NULL
		           AND NOT (%[2]s)
		      THEN 1 ELSE 0 END) AS unchanged
		FROM %[4]s`, presenceKey, winPred, liveCol, from)
	err := QueryRow(conn, q, func(stmt *sqlite.Stmt) error {
		stats.Inserted = int(stmt.ColumnInt64(0))
		stats.Updated = int(stmt.ColumnInt64(1))
		stats.DeletedMarked = int(stmt.ColumnInt64(2))
		stats.Unchanged = int(stmt.ColumnInt64(3))
		return nil
	})
	return stats, err
}
