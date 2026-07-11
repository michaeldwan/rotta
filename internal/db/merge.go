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
	Facets     KindCounts `json:"facets"`
	Goals      KindCounts `json:"goals"`
	Stamps     KindCounts `json:"stamps"`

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
// re-check it and does NOT validate status values. git.Engine.Pull makes
// the snapshot compatible before Merge sees it: a newer remote is refused
// (ErrSchemaTooNew) and an older one is forward-migrated to the local version.
// Any future caller that builds a snapshot from an untrusted or off-version
// source MUST make it schema-compatible the same way before calling Merge, or
// retired enum values merge straight in via the raw upsert below.
//
// All conflict resolution is encoded here, not in the engine. Per docs/sync.md:
//   - things: tombstone-aware LWW on MAX(updated_at, COALESCE(deleted_at, 0)),
//     (updated_host) tiebreak, for the whole row.
//   - properties: per-key LWW on MAX(updated_at, COALESCE(deleted_at, 0)),
//     (updated_by) tiebreak.
//   - edges: same as properties.
//   - comments: same tombstone-aware LWW as properties, keyed on the single id PK.
//   - facets: same tombstone-aware LWW, keyed on key.
//
// The whole merge runs in a single write transaction. ATTACH'ing the snapshot
// requires a dedicated connection, so we acquire one from the pool here.
func Merge(ctx context.Context, db *DB, snapshotPath string) (SyncStats, error) {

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
		for _, t := range []classTable{
			tblThings, tblProperties, tblEdges, tblComments, tblFacets, tblGoals, tblStamps,
		} {
			if err := upsertTable(conn, t); err != nil {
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
// tiebreakCols names the columns that break an equal-timestamp LWW tie, most
// significant first — the next column decides only when every earlier one also
// ties (see the var block below for each table's choice, and winPred for the
// chain). An empty slice means no tiebreak.
type classTable struct {
	name         string
	pk           []string
	lww          func(alias string) string
	tombstone    bool
	tiebreakCols []string
}

func tombstoneLWW(a string) string {
	return "MAX(" + a + ".updated_at, COALESCE(" + a + ".deleted_at, 0))"
}

func appendOnlyLWW(a string) string {
	return "MAX(" + a + ".created_at, COALESCE(" + a + ".deleted_at, 0))"
}

// The per-table classifier configuration. Each merge upsert and the classifier
// reference these descriptors directly, so the LWW rule has one definition per
// table. things, properties, edges, comments, facets, and goals use
// tombstoneLWW (an updated_at/deleted_at timestamp) with a single tiebreak:
// things tiebreaks on updated_host, the rest on updated_by (they have no host
// column). stamps is the exception on both counts: it uses appendOnlyLWW
// (created_at/deleted_at — stamps are append-only and have no updated_at) and
// tiebreaks on two columns, actor then bound_digest.
//
// Here is why stamps needs that second tiebreak. Every other table's rows only
// ever change through a live local write, which always advances the row's LWW
// timestamp — so a same-timestamp tie only happens between two writes that are
// also identical in substance, and the single actor/updated_by tiebreak just
// picks one deterministically. Stamps are different: migration 025 backfills
// bound_digest once, offline, on each peer independently, reusing the SAME
// (id, created_at, actor) — deriving it from that peer's own
// possibly-unsynced-with-a-sibling-peer goal text. Two peers that migrate
// while holding diverged, not-yet-synced edits to the same goal can
// therefore port the same append-only stamp row to two DIFFERENT bound_digest
// byte values under an otherwise-identical (created_at, actor) — a tie the
// single-tiebreak rule would never resolve, since the row never gets a new
// timestamp to win on (append-only stamps are never re-touched by a later local
// write the way an editable row is). bound_digest as a second tiebreak converges
// that split instead of leaving it permanent: whichever peer's ported value
// compares lexically greater becomes every peer's answer once they've synced (in
// either direction, any number of times) — and a real 16-byte digest always
// compares greater than the 1-byte x'00' sentinel migration 025 uses for an
// already-stale stamp, so where a real digest exists it wins over "stale by
// default".
var (
	tblThings     = classTable{"things", []string{"id"}, tombstoneLWW, true, []string{"updated_host"}}
	tblProperties = classTable{"properties", []string{"thing_id", "key"}, tombstoneLWW, true, []string{"updated_by"}}
	tblEdges      = classTable{"edges", []string{"source_id", "target_id", "type"}, tombstoneLWW, true, []string{"updated_by"}}
	tblComments   = classTable{"comments", []string{"id"}, tombstoneLWW, true, []string{"updated_by"}}
	tblFacets     = classTable{"facets", []string{"key"}, tombstoneLWW, true, []string{"updated_by"}}
	tblGoals      = classTable{"goals", []string{"id"}, tombstoneLWW, true, []string{"updated_by"}}
	tblStamps     = classTable{"stamps", []string{"id"}, appendOnlyLWW, true, []string{"actor", "bound_digest"}}
)

// winPred is the "src wins over dst" LWW predicate for two table aliases: a
// later effective timestamp, or an equal one broken by the first tiebreakCols
// entry that differs, most significant first. Each tiebreak column is
// COALESCE'd to an empty string so a legacy row with a NULL/absent value
// compares deterministically. src/dst are SQL aliases — "src"/"dst" in the
// classifier, "r"/"l" in the merge upserts — so the one rule serves both call
// sites.
//
// bound_digest is a BLOB, so its comparison is SQLite's byte-by-byte memcmp,
// not a numeric or textual one. The stamp tiebreak in the var block above only
// converges (see that comment) because the x'00' sentinel migration 025 uses
// for an already-stale stamp stays strictly less than any real 16-byte digest
// under that comparison — changing the sentinel or the COALESCE default would
// need to preserve that ordering.
func (t classTable) winPred(src, dst string) string {
	var p strings.Builder
	p.WriteString(t.lww(src) + " > " + t.lww(dst))
	// tied accumulates the "every prior lww/tiebreak column is equal" prefix each
	// tiebreak column extends; a Builder keeps the growth out of a loop-carried
	// string concat (the lint the += form tripped).
	var tied strings.Builder
	tied.WriteString(t.lww(src) + " = " + t.lww(dst))
	for _, col := range t.tiebreakCols {
		srcTb := "COALESCE(" + src + "." + col + ", '')"
		dstTb := "COALESCE(" + dst + "." + col + ", '')"
		p.WriteString(" OR (" + tied.String() + " AND " + srcTb + " > " + dstTb + ")")
		tied.WriteString(" AND " + srcTb + " = " + dstTb)
	}
	return "(" + p.String() + ")"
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
	b.WriteString("CASE WHEN dst.")
	b.WriteString(t.pk[0])
	b.WriteString(" IS NULL THEN 'added' ")
	if t.tombstone {
		b.WriteString("WHEN ")
		b.WriteString(win)
		b.WriteString(" AND src.deleted_at IS NOT NULL THEN 'removed' ")
	}
	b.WriteString("WHEN ")
	b.WriteString(win)
	b.WriteString(" THEN 'updated' ")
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
		{tblFacets, &stats.Facets},
		{tblGoals, &stats.Goals},
		{tblStamps, &stats.Stamps},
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

// --- the merge upsert ---
//
// One generic builder serves every synced table. It reads the column list from
// the live schema (TableColumns), so adding a synced column rides the merge
// automatically — nothing here names a column. The per-table inputs come from
// the classTable descriptor: its primary key (conflict target + join) and its
// LWW WHERE clause (upsertWinPred), in the upsert's r (remote) / l (local)
// aliases. The classifier already reported what each upsert will do, so the
// upserts no longer count; they only write.
//
// One table that motivates the schema-driven approach: comments. Its INSERT must
// carry from_status/to_status — a hand-enumerated list once dropped both,
// silently demoting tagged close-narration comments across a sync boundary
// (TestMergeCommentCarriesTransitionTags). Reading the column list from the
// schema makes that class of drop unrepresentable.
//
// The DO UPDATE SET clause now writes every non-PK column from the winning row,
// created_at/created_by included. This is uniform whole-row LWW: the row that
// wins replaces the loser wholesale, the documented model (docs/sync.md). The
// old hand-written edges/facets upserts omitted the create-time columns from
// their SET clause — an incidental asymmetry (things and comments already
// overwrote them), not a first-writer-wins guarantee. Overwriting them is the
// convergent choice: two machines that independently created the same edge/facet
// now agree on created_at after merge instead of each keeping its own.
// Goals and stamps merge through the same generic upsert as every other table.
// The digest-based staleness model (migration 025) authors content_digest and
// bound_digest as plain columns and drops the goal_content_bump /
// stamp_bind_version triggers, so a merge carries both digests on the winning
// row and nothing recomputes them mid-merge — there is no authoring trigger left
// to suppress.
func upsertTable(conn *sqlite.Conn, t classTable) error {
	cols, err := TableColumns(conn, t.name)
	if err != nil {
		return fmt.Errorf("upsert %s: %w", t.name, err)
	}
	if err := Exec(conn, buildUpsertSQL(t, ColumnNames(cols))); err != nil {
		return fmt.Errorf("upsert %s: %w", t.name, err)
	}
	return nil
}

// buildUpsertSQL renders the merge INSERT…ON CONFLICT for one table. The column
// list comes from the live schema (names), so the INSERT and SELECT carry every
// column the schema declares — no per-table SQL is hand-written. The primary key
// (conflict target + LEFT JOIN) and the LWW WHERE clause come from the classTable
// descriptor, in the r (remote) / l (local) aliases. Split out from upsertTable
// so a test can assert the emitted column list equals PRAGMA table_info.
func buildUpsertSQL(t classTable, names []string) string {
	sel := make([]string, len(names))
	for i, n := range names {
		sel[i] = "r." + QuoteIdent(n)
	}
	join := make([]string, len(t.pk))
	for i, c := range t.pk {
		join[i] = "l." + QuoteIdent(c) + " = r." + QuoteIdent(c)
	}
	return "INSERT INTO main." + QuoteIdent(t.name) + " (" + JoinIdents(names) + ")\n" +
		"SELECT " + strings.Join(sel, ", ") + "\n" +
		"FROM remote." + QuoteIdent(t.name) + " r\n" +
		"LEFT JOIN main." + QuoteIdent(t.name) + " l ON " + strings.Join(join, " AND ") + "\n" +
		"WHERE " + t.upsertWinPred("r", "l") + "\n" +
		"ON CONFLICT(" + JoinIdents(t.pk) + ") DO UPDATE SET " + UpdateAssignments(names, t.pk)
}
