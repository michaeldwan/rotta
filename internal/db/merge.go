package db

import (
	"context"
	"fmt"
	"strings"

	"zombiezen.com/go/sqlite"
	"zombiezen.com/go/sqlite/sqlitex"
)

// SyncStats summarizes one direction of a sync: per-table change counts plus a
// named changelog of the things that changed. The pull summary classifies the
// remote against local (what the remote brings); the push summary classifies
// local against the parent snapshot (what we are publishing).
type SyncStats struct {
	Things     KindCounts `json:"things"`
	Properties KindCounts `json:"properties"`
	Edges      KindCounts `json:"edges"`
	Comments   KindCounts `json:"comments"`
	Changes    KindCounts `json:"changes"`
	Facets     KindCounts `json:"facets"`

	// Changelog is the named list of things that changed (added/updated), capped
	// at changelogCap entries. More is how many further changed things were
	// elided past the cap, so the reader sees "+N more" rather than a silent
	// truncation.
	Changelog []ChangeEntry `json:"changelog"`
	More      int           `json:"more,omitempty"`
}

// KindCounts breaks a per-table outcome into the four classifier verdicts.
// added+updated+removed+unchanged equals the number of rows the source side
// contributed to the comparison.
type KindCounts struct {
	Added     int `json:"added"`     // source row missing on the destination
	Updated   int `json:"updated"`   // source wins; source live
	Removed   int `json:"removed"`   // source wins; source tombstoned
	Unchanged int `json:"unchanged"` // destination wins or rows identical
}

// ChangeEntry is one named row in the changelog: the thing's id and title plus
// the classifier verdict for it.
type ChangeEntry struct {
	Kind  string `json:"kind"`
	ID    string `json:"id"`
	Title string `json:"title"`
}

// changelogCap is how many named changelog entries print before the rest are
// summarized as "+N more".
const changelogCap = 20

// Merge reconciles a remote snapshot into the local DB and returns the pull
// summary (the remote classified against local, computed before the upserts so
// it reflects what the remote actually changed).
//
// PRECONDITION: the snapshot must be schema-compatible with this binary. Merge
// is a DB↔DB row reconciliation — by the time it runs, the wire `schema_version`
// (which lives in meta.json, not in the snapshot DB) is gone, so Merge cannot
// re-check it and does NOT validate status/type values. git.Engine.Pull makes
// the snapshot compatible before Merge sees it: a newer remote is refused
// (ErrSchemaTooNew) and an older one is forward-migrated to the local version.
// Any future caller that builds a snapshot from an untrusted or off-version
// source MUST make it schema-compatible the same way before calling Merge, or
// retired enum values merge straight in via the raw upsert below.
//
// All conflict resolution is encoded here, not in the engine. Per docs/sync.md:
//   - things: tombstone-aware LWW on MAX(updated_at, COALESCE(deleted_at, 0)),
//     (updated_by) tiebreak, for the whole row.
//   - properties: per-key LWW on MAX(updated_at, COALESCE(deleted_at, 0)),
//     (updated_by) tiebreak.
//   - edges: same as properties.
//   - comments: same tombstone-aware LWW as properties, keyed on the single id PK.
//   - facets: same tombstone-aware LWW, keyed on key.
//   - changes: append-only, insert-if-missing by id (never overwrite), then
//     purge any change row belonging to a tombstoned thing — a deleted thing
//     leaves no log, and the propagating tombstone is what enforces that on
//     every peer (see purgeTombstonedChanges).
//
// The whole merge runs in a single write transaction. ATTACH'ing the snapshot
// requires a dedicated connection, so we acquire one from the pool here.
func Merge(ctx context.Context, db *DB, snapshotPath string, actorID string) (SyncStats, error) {
	_ = actorID // reserved for stamping merge-time side effects

	conn, err := db.Conn(ctx)
	if err != nil {
		return SyncStats{}, err
	}
	defer db.Put(conn)

	if err := sqlitex.ExecuteTransient(conn,
		fmt.Sprintf("ATTACH DATABASE %s AS remote", quoteLiteral(snapshotPath)), nil); err != nil {
		return SyncStats{}, fmt.Errorf("merge: attach snapshot: %w", err)
	}
	defer func() {
		_ = sqlitex.ExecuteTransient(conn, "DETACH DATABASE remote", nil)
	}()

	var stats SyncStats
	err = WithTx(conn, func() error {
		// Classify the remote against local BEFORE the upserts, while local still
		// holds its pre-merge state — afterward the winning rows match and the
		// diff would be empty.
		var cerr error
		if stats, cerr = classify(conn, "remote", "main"); cerr != nil {
			return cerr
		}
		for _, upsert := range []func(*sqlite.Conn) error{
			upsertThings, upsertProperties, upsertEdges,
			upsertComments, insertChanges, upsertFacets,
			purgeTombstonedChanges,
		} {
			if err := upsert(conn); err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		return SyncStats{}, fmt.Errorf("merge: %w", err)
	}
	return stats, nil
}

// PushStats describes what local (about to be pushed) has that the parent
// commit's snapshot didn't. It is the push-direction half of the same generic
// classifier Merge uses for the pull summary: source = local (main), destination
// = the parent snapshot.
func PushStats(ctx context.Context, db *DB, parentSnapshotPath string) (SyncStats, error) {
	conn, err := db.Conn(ctx)
	if err != nil {
		return SyncStats{}, err
	}
	defer db.Put(conn)

	if err := sqlitex.ExecuteTransient(conn,
		fmt.Sprintf("ATTACH DATABASE %s AS parent", quoteLiteral(parentSnapshotPath)), nil); err != nil {
		return SyncStats{}, fmt.Errorf("push stats: attach parent: %w", err)
	}
	defer func() {
		_ = sqlitex.ExecuteTransient(conn, "DETACH DATABASE parent", nil)
	}()

	stats, err := classify(conn, "main", "parent")
	if err != nil {
		return SyncStats{}, fmt.Errorf("push stats: %w", err)
	}
	return stats, nil
}

// --- the classifier ---

// classTable describes how one synced table is compared. lww builds the
// last-writer-wins expression for a given table alias; tombstone marks tables
// that carry deleted_at (so a winning source tombstone classifies as removed);
// hasUpdatedBy marks tables with the updated_by actor tiebreak (every table but
// the append-only changes audit).
type classTable struct {
	name         string
	pk           []string
	lww          func(alias string) string
	tombstone    bool
	hasUpdatedBy bool
}

func createdAtLWW(a string) string { return a + ".created_at" }
func tombstoneLWW(a string) string {
	return "MAX(" + a + ".updated_at, COALESCE(" + a + ".deleted_at, 0))"
}

// The per-table classifier configuration. Each merge upsert and the classifier
// reference these descriptors directly, so the LWW rule has one definition per
// table. changes is append-only: its lww is the immutable created_at and it has
// no updated_by, so the comparison only ever yields added/unchanged.
var (
	tblThings     = classTable{"things", []string{"id"}, tombstoneLWW, true, true}
	tblProperties = classTable{"properties", []string{"thing_id", "key"}, tombstoneLWW, true, true}
	tblEdges      = classTable{"edges", []string{"source_id", "target_id", "type"}, tombstoneLWW, true, true}
	tblComments   = classTable{"comments", []string{"id"}, tombstoneLWW, true, true}
	tblChanges    = classTable{"changes", []string{"id"}, createdAtLWW, false, false}
	tblFacets     = classTable{"facets", []string{"key"}, tombstoneLWW, true, true}
)

// winPred is the "src wins over dst" LWW predicate for two table aliases: a
// later effective timestamp, or an equal one broken by the lexically-larger
// updated_by. src/dst are SQL aliases — "src"/"dst" in the classifier,
// "r"/"l" in the merge upserts — so the one rule serves both call sites.
func (t classTable) winPred(src, dst string) string {
	p := t.lww(src) + " > " + t.lww(dst)
	if t.hasUpdatedBy {
		p += " OR (" + t.lww(src) + " = " + t.lww(dst) + " AND " + src + ".updated_by > " + dst + ".updated_by)"
	}
	return "(" + p + ")"
}

// upsertWinPred is the WHERE clause each merge upsert gates on: take the src row
// when dst is absent (the LEFT JOIN left dst NULL), or when src wins the LWW. It
// is winPred plus the absent-dst case the classifier scores separately as
// "added" — same rule, the shape the INSERT…SELECT needs.
func (t classTable) upsertWinPred(src, dst string) string {
	return dst + "." + t.pk[0] + " IS NULL OR " + t.winPred(src, dst)
}

// kindCase is the CASE expression that labels a (src, dst) row pair as
// added/updated/removed/unchanged. It shares winPred with the merge upserts so
// the count is what the merge would actually do.
func (t classTable) kindCase() string {
	win := t.winPred("src", "dst")
	var b strings.Builder
	b.WriteString("CASE WHEN dst." + t.pk[0] + " IS NULL THEN 'added' ")
	if t.tombstone {
		b.WriteString("WHEN " + win + " AND src.deleted_at IS NOT NULL THEN 'removed' ")
	}
	b.WriteString("WHEN " + win + " THEN 'updated' ")
	b.WriteString("ELSE 'unchanged' END")
	return b.String()
}

// from builds the "<srcDB>.<table> AS src LEFT JOIN <dstDB>.<table> AS dst ON …"
// clause shared by the count and changelog queries.
func (t classTable) from(srcDB, dstDB string) string {
	on := make([]string, len(t.pk))
	for i, c := range t.pk {
		on[i] = "dst." + c + " = src." + c
	}
	return fmt.Sprintf("%s.%s AS src LEFT JOIN %s.%s AS dst ON %s",
		srcDB, t.name, dstDB, t.name, strings.Join(on, " AND "))
}

// classify runs the generic classifier over every synced table in the given
// direction (srcDB rows compared against dstDB), returning per-table counts and
// a things-level changelog. srcDB/dstDB are ATTACH aliases ("remote"/"main" for
// pull, "main"/"parent" for push).
func classify(conn *sqlite.Conn, srcDB, dstDB string) (SyncStats, error) {
	var stats SyncStats
	for _, e := range []struct {
		t    classTable
		into *KindCounts
	}{
		{tblThings, &stats.Things},
		{tblProperties, &stats.Properties},
		{tblEdges, &stats.Edges},
		{tblComments, &stats.Comments},
		{tblChanges, &stats.Changes},
		{tblFacets, &stats.Facets},
	} {
		counts, err := classifyCounts(conn, srcDB, dstDB, e.t)
		if err != nil {
			return SyncStats{}, fmt.Errorf("classify %s: %w", e.t.name, err)
		}
		*e.into = counts
	}

	changelog, err := classifyChangelog(conn, srcDB, dstDB)
	if err != nil {
		return SyncStats{}, fmt.Errorf("classify changelog: %w", err)
	}
	stats.Changelog = changelog
	if changed := stats.Things.Added + stats.Things.Updated + stats.Things.Removed; changed > changelogCap {
		stats.More = changed - changelogCap
	}
	return stats, nil
}

// classifyCounts groups one table's row pairs by classifier verdict.
func classifyCounts(conn *sqlite.Conn, srcDB, dstDB string, t classTable) (KindCounts, error) {
	q := fmt.Sprintf("SELECT k, COUNT(*) FROM (SELECT %s AS k FROM %s) GROUP BY k",
		t.kindCase(), t.from(srcDB, dstDB))
	var counts KindCounts
	err := Query(conn, q, func(stmt *sqlite.Stmt) error {
		n := int(stmt.ColumnInt64(1))
		switch stmt.ColumnText(0) {
		case "added":
			counts.Added = n
		case "updated":
			counts.Updated = n
		case "removed":
			counts.Removed = n
		case "unchanged":
			counts.Unchanged = n
		}
		return nil
	})
	return counts, err
}

// classifyChangelog returns the named list of things that changed (the nouns a
// human skims), capped at changelogCap+1 rows so the caller can tell whether the
// cap was exceeded. Other tables contribute only to the counts.
func classifyChangelog(conn *sqlite.Conn, srcDB, dstDB string) ([]ChangeEntry, error) {
	q := fmt.Sprintf(`SELECT id, title, k FROM (
		SELECT src.id AS id, src.title AS title, %s AS k FROM %s)
		WHERE k <> 'unchanged' ORDER BY k, id LIMIT %d`,
		tblThings.kindCase(), tblThings.from(srcDB, dstDB), changelogCap+1)

	var entries []ChangeEntry
	err := Query(conn, q, func(stmt *sqlite.Stmt) error {
		entries = append(entries, ChangeEntry{
			ID:    stmt.ColumnText(0),
			Title: stmt.ColumnText(1),
			Kind:  stmt.ColumnText(2),
		})
		return nil
	})
	if err != nil {
		return nil, err
	}
	if len(entries) > changelogCap {
		entries = entries[:changelogCap]
	}
	return entries, nil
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

// --- the merge upserts ---
//
// Each upsert gates its WHERE on classTable.upsertWinPred — the same LWW rule
// the classifier counts, in the upsert's r (remote) / l (local) aliases — then
// mutates main from the ATTACH'd remote. The classifier already reported what
// these will do, so the upserts no longer count; they only write.

func upsertThings(conn *sqlite.Conn) error {
	upsert := `
		INSERT INTO main.things (id, title, body, status, type, subtype, created_at, updated_at, updated_by, outcome, conditions, deleted_at, deleted_by)
		SELECT r.id, r.title, r.body, r.status, r.type, r.subtype, r.created_at, r.updated_at, r.updated_by, r.outcome, r.conditions, r.deleted_at, r.deleted_by
		FROM remote.things r
		LEFT JOIN main.things l ON l.id = r.id
		WHERE ` + tblThings.upsertWinPred("r", "l") + `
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
		  conditions = excluded.conditions,
		  deleted_at = excluded.deleted_at,
		  deleted_by = excluded.deleted_by`
	if err := Exec(conn, upsert); err != nil {
		return fmt.Errorf("upsert things: %w", err)
	}
	return nil
}

func upsertProperties(conn *sqlite.Conn) error {
	const join = "LEFT JOIN main.properties l ON l.thing_id = r.thing_id AND l.key = r.key"
	upsert := `
		INSERT INTO main.properties (thing_id, key, value, updated_at, updated_by, deleted_at, deleted_by)
		SELECT r.thing_id, r.key, r.value, r.updated_at, r.updated_by, r.deleted_at, r.deleted_by
		FROM remote.properties r
		` + join + `
		WHERE ` + tblProperties.upsertWinPred("r", "l") + `
		ON CONFLICT(thing_id, key) DO UPDATE SET
		  value = excluded.value,
		  updated_at = excluded.updated_at,
		  updated_by = excluded.updated_by,
		  deleted_at = excluded.deleted_at,
		  deleted_by = excluded.deleted_by`
	if err := Exec(conn, upsert); err != nil {
		return fmt.Errorf("upsert properties: %w", err)
	}
	return nil
}

func upsertEdges(conn *sqlite.Conn) error {
	const join = "LEFT JOIN main.edges l ON l.source_id = r.source_id AND l.target_id = r.target_id AND l.type = r.type"
	upsert := `
		INSERT INTO main.edges (source_id, target_id, type, reason, created_at, created_by,
		                        updated_at, updated_by, deleted_at, deleted_by)
		SELECT r.source_id, r.target_id, r.type, r.reason, r.created_at, r.created_by,
		       r.updated_at, r.updated_by, r.deleted_at, r.deleted_by
		FROM remote.edges r
		` + join + `
		WHERE ` + tblEdges.upsertWinPred("r", "l") + `
		ON CONFLICT(source_id, target_id, type) DO UPDATE SET
		  reason = excluded.reason,
		  updated_at = excluded.updated_at,
		  updated_by = excluded.updated_by,
		  deleted_at = excluded.deleted_at,
		  deleted_by = excluded.deleted_by`
	if err := Exec(conn, upsert); err != nil {
		return fmt.Errorf("upsert edges: %w", err)
	}
	return nil
}

// upsertComments merges the standalone comments table with the same tombstone-
// aware LWW rule as properties/edges, keyed on the single id PK. Timestamps are
// INTEGER epoch-ms, so the numeric MAX/compare is direct — a retraction
// (deleted_at set, later than updated_at) wins by LWW and propagates as a
// tombstone. The retraction path is forward-compat scaffolding: comments are
// not editable yet (no UpdateComment/RetractComment surface), so today every
// live comment has deleted_at NULL and updated_at == created_at.
func upsertComments(conn *sqlite.Conn) error {
	const join = "LEFT JOIN main.comments l ON l.id = r.id"
	upsert := `
		INSERT INTO main.comments (id, thing_id, title, body, scope, created_at, created_by, session, updated_at, updated_by, deleted_at)
		SELECT r.id, r.thing_id, r.title, r.body, r.scope, r.created_at, r.created_by, r.session, r.updated_at, r.updated_by, r.deleted_at
		FROM remote.comments r
		` + join + `
		WHERE ` + tblComments.upsertWinPred("r", "l") + `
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
		return fmt.Errorf("upsert comments: %w", err)
	}
	return nil
}

// insertChanges merges the append-only audit. Changes are immutable: insert
// rows whose ID isn't present locally, no-op otherwise.
func insertChanges(conn *sqlite.Conn) error {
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
		return fmt.Errorf("insert changes: %w", err)
	}
	return nil
}

// purgeTombstonedChanges deletes every change row whose subject is a tombstoned
// thing — the thing itself, or an edge with a tombstoned endpoint. It runs after
// the upserts so the thing tombstones are already applied, and it makes the
// "delete removes the log" rule sync-safe: insertChanges may have re-inserted a
// lagging peer's change rows for a since-deleted thing, and a local thing the
// merge just tombstoned still has its old change rows; both are swept here. The
// thing tombstone propagates, so on every peer this purge keeps the deleted
// thing's log from coming back.
//
// An edge with one deleted and one surviving endpoint is gone (the edge is
// tombstoned with its endpoint), so its change rows go too — which also drops
// that edge event from the surviving endpoint's `things log`. That is the
// intended outcome: keeping the row would leave the live thing's log pointing at
// a deleted thing. Same rule as DeleteThing applies locally; this is its merge
// half.
//
// Cost: runs every merge over the whole tombstone set, not scoped to the rows
// this pull touched. The changes side is indexed — SQLite's OR-union plan
// searches changes via idx_changes_thing / idx_changes_edge_exact /
// idx_changes_edge_target, one lookup per tombstoned id — so the only scan is
// the `SELECT id FROM things WHERE deleted_at IS NOT NULL` subquery (the live
// partial indexes cover the complement, not the tombstoned rows). The merge
// already full-scans things in classify, so this extra scan is marginal. If it
// ever matters, a partial index on tombstoned things turns it into an index
// scan, or scope the purge to ids touched this pull.
//
// One cosmetic effect: the changes classifier runs before the upserts and counts
// a lagging peer's change rows for a since-deleted thing as added, even though
// this purge then removes them. The over-count is transient — it clears once
// that peer pulls the tombstone — and the count is only a sync-summary stat.
func purgeTombstonedChanges(conn *sqlite.Conn) error {
	const del = `
		DELETE FROM main.changes
		WHERE thing_id       IN (SELECT id FROM main.things WHERE deleted_at IS NOT NULL)
		   OR edge_source_id IN (SELECT id FROM main.things WHERE deleted_at IS NOT NULL)
		   OR edge_target_id IN (SELECT id FROM main.things WHERE deleted_at IS NOT NULL)`
	if err := Exec(conn, del); err != nil {
		return fmt.Errorf("purge tombstoned changes: %w", err)
	}
	return nil
}

// upsertFacets merges facet declarations with the same LWW rule as edges/
// properties: max(updated_at, deleted_at), actor tiebreak.
func upsertFacets(conn *sqlite.Conn) error {
	const join = "LEFT JOIN main.facets l ON l.key = r.key"
	upsert := `
		INSERT INTO main.facets (key, multi_value, auto_populate, created_at, updated_at, updated_by, deleted_at, deleted_by)
		SELECT r.key, r.multi_value, r.auto_populate, r.created_at, r.updated_at, r.updated_by, r.deleted_at, r.deleted_by
		FROM remote.facets r
		` + join + `
		WHERE ` + tblFacets.upsertWinPred("r", "l") + `
		ON CONFLICT(key) DO UPDATE SET
		  multi_value   = excluded.multi_value,
		  auto_populate = excluded.auto_populate,
		  updated_at    = excluded.updated_at,
		  updated_by    = excluded.updated_by,
		  deleted_at    = excluded.deleted_at,
		  deleted_by    = excluded.deleted_by`
	if err := Exec(conn, upsert); err != nil {
		return fmt.Errorf("upsert facets: %w", err)
	}
	return nil
}
