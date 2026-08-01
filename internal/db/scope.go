package db

import (
	"encoding/json"
	"fmt"
	"slices"
	"sort"
	"strings"
	"time"

	"zombiezen.com/go/sqlite"

	"github.com/michaeldwan/things/internal/jsonutil"
	"github.com/michaeldwan/things/internal/provenance"
)

// scopeMatchSQL renders a boolean predicate that is true when the thing under
// the table alias tbl has a scopes-column array containing any of n
// caller-supplied typed ids. The n values are bound as positional `?` parameters
// in order; the caller appends them to its arg slice.
//
// scopes is the multi-value project column, a JSON array of typed kind:value
// ids. json_each unrolls the array so a thing in two projects matches a filter
// on either. tbl is the column-qualified things alias (e.g. `t`,
// `things_live`); the json_each correlates to that row's scopes directly — no
// properties join.
func scopeMatchSQL(tbl string, n int) string {
	// Guard: n==0 would make ph empty, causing ph[:len(ph)-2] to panic.
	// Callers only invoke scopeMatchSQL when they have values to bind (n>0),
	// but return a never-true predicate defensively rather than panic.
	if n <= 0 {
		return "0"
	}
	ph := strings.Repeat("?, ", n)
	ph = ph[:len(ph)-2] // trim trailing ", "
	return "EXISTS (SELECT 1 FROM json_each(" + tbl + ".scopes) je " +
		"WHERE je.value IN (" + ph + "))"
}

// DistinctScopes returns the sorted set of typed scope ids present across live
// things — the project list the web scope selector is populated from. The values
// are the prefixed kind:value form stored on the column (e.g. project:alpha,
// git:github.com/...); callers show them raw, no stripping.
//
// json_each unrolls each thing's scopes array so a multi-project thing
// contributes every value.
func DistinctScopes(conn *sqlite.Conn) ([]string, error) {
	var out []string
	err := Query(conn,
		`SELECT DISTINCT je.value
		   FROM things_live, json_each(things_live.scopes) je
		  WHERE je.value IS NOT NULL
		  ORDER BY je.value`,
		func(stmt *sqlite.Stmt) error {
			out = append(out, stmt.ColumnText(0))
			return nil
		},
	)
	if err != nil {
		return nil, fmt.Errorf("distinct scopes: %w", err)
	}
	return out, nil
}

// HasScope reports whether any row (live or tombstoned) carries the given scope
// id in its scopes array.
func HasScope(conn *sqlite.Conn, scope string) (bool, error) {
	var found bool
	err := QueryRow(conn,
		`SELECT 1 FROM things, json_each(things.scopes) je
		  WHERE je.value = ? LIMIT 1`,
		func(stmt *sqlite.Stmt) error {
			found = true
			return nil
		},
		scope,
	)
	if err != nil {
		return false, fmt.Errorf("has scope: %w", err)
	}
	return found, nil
}

// ScopeCounts is the per-status and tombstone tally for one scope.
type ScopeCounts struct {
	Open     int `json:"open"`
	Done     int `json:"done"`
	Canceled int `json:"canceled"`
	Deleted  int `json:"deleted"`
}

// ScopeShared names another scope and the number of rows that carry both ids.
type ScopeShared struct {
	Scope  string `json:"scope"`
	Things int    `json:"things"`
}

// ScopeCrossing names another scope and the number of live edges joining this
// scope to a row that does not carry it. Scope is nil for the synthetic
// unscoped counterpart.
type ScopeCrossing struct {
	Scope *string `json:"scope"`
	Edges int     `json:"edges"`
}

// ScopeListEntry is one row of the `things scope list` survey.
// Scope is nil only for the synthetic unscoped row; otherwise it carries the
// typed kind:value id.
type ScopeListEntry struct {
	Scope         *string         `json:"scope"`
	Resolved      bool            `json:"resolved"`
	Counts        ScopeCounts     `json:"counts"`
	FirstActivity string          `json:"first_activity"`
	LastActivity  string          `json:"last_activity"`
	SharedWith    []ScopeShared   `json:"shared_with"`
	Crossing      []ScopeCrossing `json:"crossing"`
}

// scopeSurveyRaw holds intermediate aggregates for one scope while the survey
// is being assembled.
type scopeSurveyRaw struct {
	scope         string
	counts        ScopeCounts
	firstActivity int64
	lastActivity  int64
	sharedWith    map[string]int
	crossing      map[string]int
}

// SurveyScopes returns a complete survey of every scope represented in the
// store, including tombstoned-only scopes and a synthetic null-scope row for
// unscoped things. Entries are sorted by last activity descending, then by
// scope ascending (the null scope row sorts last on scope).
//
// resolved is the current cwd/project resolution set; each entry's Resolved
// field is true when that scope is present in the set. An empty/unresolved
// resolved set leaves every entry as Resolved:false, including the synthetic
// unscoped row.
func SurveyScopes(conn *sqlite.Conn, resolved map[string]bool) ([]ScopeListEntry, error) {
	var entries []ScopeListEntry
	err := withReadTx(conn, func() error {
		byScope := map[string]*scopeSurveyRaw{}

		scopeAgg := func(scope string) *scopeSurveyRaw {
			r, ok := byScope[scope]
			if !ok {
				r = &scopeSurveyRaw{
					scope:         scope,
					firstActivity: 1<<63 - 1,
					sharedWith:    map[string]int{},
					crossing:      map[string]int{},
				}
				byScope[scope] = r
			}
			return r
		}

		// Per-scope aggregates across all things rows, live and tombstoned.
		// DISTINCT collapses duplicate scope ids within one row's array so the
		// counts are row counts, not array-element counts.
		err := Query(conn,
			`WITH thing_scopes AS (
				SELECT DISTINCT t.id, je.value, t.deleted_at, t.status, t.created_at, t.updated_at
				  FROM things t, json_each(t.scopes) je
				 WHERE je.value IS NOT NULL
			)
			SELECT value,
					SUM(CASE WHEN deleted_at IS NULL AND status = 'open'     THEN 1 ELSE 0 END) AS open_count,
					SUM(CASE WHEN deleted_at IS NULL AND status = 'done'     THEN 1 ELSE 0 END) AS done_count,
					SUM(CASE WHEN deleted_at IS NULL AND status = 'canceled' THEN 1 ELSE 0 END) AS canceled_count,
					SUM(CASE WHEN deleted_at IS NOT NULL                       THEN 1 ELSE 0 END) AS deleted_count,
					MIN(created_at) AS first_created,
					MAX(updated_at) AS last_updated
			   FROM thing_scopes
			  GROUP BY value`,
			func(stmt *sqlite.Stmt) error {
				r := scopeAgg(stmt.ColumnText(0))
				r.counts.Open = int(stmt.ColumnInt64(1))
				r.counts.Done = int(stmt.ColumnInt64(2))
				r.counts.Canceled = int(stmt.ColumnInt64(3))
				r.counts.Deleted = int(stmt.ColumnInt64(4))
				r.firstActivity = min(r.firstActivity, stmt.ColumnInt64(5))
				r.lastActivity = max(r.lastActivity, stmt.ColumnInt64(6))
				return nil
			},
		)
		if err != nil {
			return fmt.Errorf("survey scopes: aggregate: %w", err)
		}

		// Synthetic null-scope row for things with an empty scopes array.
		err = QueryRow(conn,
			`SELECT SUM(CASE WHEN deleted_at IS NULL AND status = 'open'     THEN 1 ELSE 0 END) AS open_count,
					SUM(CASE WHEN deleted_at IS NULL AND status = 'done'     THEN 1 ELSE 0 END) AS done_count,
					SUM(CASE WHEN deleted_at IS NULL AND status = 'canceled' THEN 1 ELSE 0 END) AS canceled_count,
					SUM(CASE WHEN deleted_at IS NOT NULL                       THEN 1 ELSE 0 END) AS deleted_count,
					MIN(created_at) AS first_created,
					MAX(updated_at) AS last_updated
			   FROM things
			  WHERE json_array_length(scopes) = 0`,
			func(stmt *sqlite.Stmt) error {
				if stmt.ColumnType(0) == sqlite.TypeNull {
					return nil
				}
				r := scopeAgg("")
				r.counts.Open = int(stmt.ColumnInt64(0))
				r.counts.Done = int(stmt.ColumnInt64(1))
				r.counts.Canceled = int(stmt.ColumnInt64(2))
				r.counts.Deleted = int(stmt.ColumnInt64(3))
				r.firstActivity = stmt.ColumnInt64(4)
				r.lastActivity = stmt.ColumnInt64(5)
				return nil
			},
		)
		if err != nil {
			return fmt.Errorf("survey scopes: unscoped: %w", err)
		}

		// Symmetric shared-scope counts. For every unordered scope pair on a row,
		// record the count on both sides. DISTINCT keeps duplicate ids in a row's
		// array from inflating the count.
		err = Query(conn,
			`WITH thing_scope_pairs AS (
				SELECT DISTINCT t.id, a.value AS a, b.value AS b
				  FROM things t
				  JOIN json_each(t.scopes) a ON a.value IS NOT NULL
				  JOIN json_each(t.scopes) b ON b.value IS NOT NULL AND b.value > a.value
				 WHERE json_array_length(t.scopes) >= 2
			)
			SELECT a, b, COUNT(*) AS n
			   FROM thing_scope_pairs
			  GROUP BY a, b`,
			func(stmt *sqlite.Stmt) error {
				s1 := stmt.ColumnText(0)
				s2 := stmt.ColumnText(1)
				n := int(stmt.ColumnInt64(2))
				scopeAgg(s1).sharedWith[s2] += n
				scopeAgg(s2).sharedWith[s1] += n
				return nil
			},
		)
		if err != nil {
			return fmt.Errorf("survey scopes: shared: %w", err)
		}

		// Live edge crossing counts. For each scope, count edges that connect a row
		// carrying that scope to a live row that does not, attributing each edge to
		// exactly one counterpart scope on the far side so multi-scope endpoints do
		// not multiply the count through every scope pair.
		type endpoint struct {
			scopes []string
		}
		edges := []struct {
			src endpoint
			dst endpoint
		}{}
		err = Query(conn,
			`SELECT s.scopes, t.scopes
			   FROM edges_live e
			   JOIN things_live s ON s.id = e.source_id
			   JOIN things_live t ON t.id = e.target_id`,
			func(stmt *sqlite.Stmt) error {
				var srcScopes, dstScopes []string
				if err := json.Unmarshal([]byte(stmt.ColumnText(0)), &srcScopes); err != nil {
					return fmt.Errorf("parse source scopes: %w", err)
				}
				if err := json.Unmarshal([]byte(stmt.ColumnText(1)), &dstScopes); err != nil {
					return fmt.Errorf("parse target scopes: %w", err)
				}
				edges = append(edges, struct {
					src endpoint
					dst endpoint
				}{src: endpoint{scopes: srcScopes}, dst: endpoint{scopes: dstScopes}})
				return nil
			},
		)
		if err != nil {
			return fmt.Errorf("survey scopes: crossing: %w", err)
		}

		for i := range edges {
			e := &edges[i]
			// Neither endpoint crosses a project boundary when both are unscoped.
			if len(e.src.scopes) == 0 && len(e.dst.scopes) == 0 {
				continue
			}
			// Attribute the edge once for each side. The counterpart is the
			// lexicographically smallest scope on the far endpoint, or "" for an
			// unscoped far endpoint (rendered as null in JSON).
			attributeCrossing := func(sideScopes, otherScopes []string) {
				sideDistinct := slices.Compact(slices.Sorted(slices.Values(sideScopes)))
				if len(sideDistinct) == 0 {
					// Unscoped side; the other endpoint must carry scopes because the
					// both-empty case is handled above.
					counterpart := ""
					for _, s := range otherScopes {
						if counterpart == "" || s < counterpart {
							counterpart = s
						}
					}
					scopeAgg("").crossing[counterpart]++
					return
				}
				otherDistinct := slices.Compact(slices.Sorted(slices.Values(otherScopes)))
				counterpart := ""
				if len(otherDistinct) > 0 {
					counterpart = otherDistinct[0]
				}
				for _, s := range sideDistinct {
					if !slices.Contains(otherDistinct, s) {
						scopeAgg(s).crossing[counterpart]++
					}
				}
			}
			attributeCrossing(e.src.scopes, e.dst.scopes)
			attributeCrossing(e.dst.scopes, e.src.scopes)
		}

		entries = make([]ScopeListEntry, 0, len(byScope))
		for scope, raw := range byScope {
			if raw.firstActivity == 1<<63-1 {
				// No rows contributed to this scope (crossing-only synthetic
				// unscoped scope). Emit empty activity values.
				raw.firstActivity = 0
			}
			var scopePtr *string
			if scope != "" {
				scopePtr = &scope
			}
			entry := ScopeListEntry{
				Scope:         scopePtr,
				Resolved:      resolved[scope],
				Counts:        raw.counts,
				FirstActivity: FormatMS(raw.firstActivity),
				LastActivity:  FormatMS(raw.lastActivity),
			}
			entry.SharedWith = make([]ScopeShared, 0, len(raw.sharedWith))
			for other, n := range raw.sharedWith {
				entry.SharedWith = append(entry.SharedWith, ScopeShared{Scope: other, Things: n})
			}
			sort.Slice(entry.SharedWith, func(i, j int) bool {
				return entry.SharedWith[i].Scope < entry.SharedWith[j].Scope
			})
			entry.Crossing = make([]ScopeCrossing, 0, len(raw.crossing))
			for other, n := range raw.crossing {
				var counterpart *string
				if other != "" {
					s := other
					counterpart = &s
				}
				entry.Crossing = append(entry.Crossing, ScopeCrossing{Scope: counterpart, Edges: n})
			}
			sort.Slice(entry.Crossing, func(i, j int) bool {
				return scopePtrCompare(entry.Crossing[i].Scope, entry.Crossing[j].Scope) < 0
			})
			entries = append(entries, entry)
		}

		sort.Slice(entries, func(i, j int) bool {
			if entries[i].LastActivity != entries[j].LastActivity {
				return entries[i].LastActivity > entries[j].LastActivity
			}
			return scopePtrCompare(entries[i].Scope, entries[j].Scope) < 0
		})

		return nil
	})
	if err != nil {
		return nil, err
	}
	return entries, nil
}

// scopePtrCompare compares two nullable scope strings for deterministic
// ordering. nil (the synthetic unscoped row) sorts after every real scope.
func scopePtrCompare(a, b *string) int {
	// Map nil to a high sentinel so the synthetic unscoped row is always last
	// among equal last-activity timestamps; real scope ids are lowercase ASCII.
	const nilSentinel = "~"
	as, bs := nilSentinel, nilSentinel
	if a != nil {
		as = *a
	}
	if b != nil {
		bs = *b
	}
	return strings.Compare(as, bs)
}

// RenameScopeResult reports the outcome of renaming one scope id to another.
type RenameScopeResult struct {
	ThingsRewritten int  `json:"things_rewritten"`
	Merged          bool `json:"merged"`
}

// DeleteScopeResult reports the computed or executed effect of permanently
// removing one scope id from the store. It intentionally omits the backup path:
// that is a CLI-side decision taken only after the preview proves safe.
type DeleteScopeResult struct {
	Scope         string    `json:"scope"`
	DryRun        bool      `json:"dry_run"`
	ThingsDeleted int       `json:"things_deleted"`
	ThingsKept    int       `json:"things_kept"`
	EdgesSevered  int       `json:"edges_severed"`
	StrandedTasks []TaskRef `json:"stranded_tasks"`
}

// RenameScope replaces oldID with newID on the scopes array of every row in
// things — live and tombstoned. It treats the array as a set: duplicates of
// either id collapse to one copy of newID, and rows already carrying both
// ids end with a single copy of newID. It returns an error when oldID matches
// no row, or when oldID and newID are the same.
func RenameScope(conn *sqlite.Conn, oldID, newID string) (RenameScopeResult, error) {
	var result RenameScopeResult
	if oldID == newID {
		return result, &ValidationError{
			Field:   "from",
			Message: "cannot rename a scope to itself",
		}
	}

	err := WithTx(conn, func() error {
		// Determine whether the target already exists anywhere in the store so the
		// caller can report whether this was a merge.
		var merged bool
		if err := QueryRow(conn,
			`SELECT 1 FROM things, json_each(things.scopes) je
			  WHERE je.value = ? LIMIT 1`,
			func(stmt *sqlite.Stmt) error {
				merged = true
				return nil
			},
			newID,
		); err != nil {
			return fmt.Errorf("rename scope: check target: %w", err)
		}

		type row struct {
			id     string
			scopes []string
		}
		var rows []row
		if err := Query(conn,
			`SELECT id, scopes FROM things
			  WHERE EXISTS (SELECT 1 FROM json_each(things.scopes) WHERE value = ?)`,
			func(stmt *sqlite.Stmt) error {
				var r row
				r.id = stmt.ColumnText(0)
				if err := json.Unmarshal([]byte(stmt.ColumnText(1)), &r.scopes); err != nil {
					return fmt.Errorf("parse scopes for %s: %w", r.id, err)
				}
				rows = append(rows, r)
				return nil
			},
			oldID,
		); err != nil {
			return fmt.Errorf("rename scope: collect rows: %w", err)
		}
		if len(rows) == 0 {
			return &ValidationError{
				Field:   "from",
				Message: "scope not found in store: " + oldID,
			}
		}

		nowMs := time.Now().UnixMilli()
		actor := provenance.CurrentActor()
		session := provenance.CurrentSession()

		for _, r := range rows {
			seen := make(map[string]struct{}, len(r.scopes))
			updated := make([]string, 0, len(r.scopes))
			for _, s := range r.scopes {
				if s == oldID {
					s = newID
				}
				if _, ok := seen[s]; ok {
					continue
				}
				seen[s] = struct{}{}
				updated = append(updated, s)
			}
			slices.Sort(updated)

			scopesJSON, err := jsonutil.Marshal(updated)
			if err != nil {
				return fmt.Errorf("marshal scopes for %s: %w", r.id, err)
			}
			if err := Exec(conn,
				`UPDATE things
				    SET scopes = ?, updated_at = ?, updated_by = ?, updated_session = ?
				  WHERE id = ?`,
				string(scopesJSON), nowMs, actor, session, r.id,
			); err != nil {
				return fmt.Errorf("update scopes for %s: %w", r.id, err)
			}
		}

		result.ThingsRewritten = len(rows)
		result.Merged = merged
		return nil
	})
	if err != nil {
		return result, err
	}
	return result, nil
}

// DeleteScope previews or permanently removes a scope. When dryRun is true the
// store is read but not changed. When dryRun is false, the mutation is atomic:
// if any live task would be left without a live plan-or-task child_of parent,
// the transaction rolls back and a TaskParentError is returned. Otherwise every
// row whose distinct scope set is exactly the target is hard-deleted (cascading
// owned data through the schema's foreign keys), the target is stripped from
// rows carrying other scopes, and unscoped rows are untouched.
func DeleteScope(conn *sqlite.Conn, scope string, dryRun bool) (DeleteScopeResult, error) {
	var result DeleteScopeResult
	if scope == "" {
		return result, &ValidationError{
			Field:   "scope",
			Message: "scope argument must not be empty",
		}
	}
	if dryRun {
		err := withReadTx(conn, func() error {
			var err error
			result, err = deleteScopeInTx(conn, scope, true)
			return err
		})
		if err != nil {
			return result, err
		}
		return result, nil
	}
	err := WithTx(conn, func() error {
		var err error
		result, err = deleteScopeInTx(conn, scope, false)
		return err
	})
	if err != nil {
		return result, err
	}
	return result, nil
}

// deleteScopeInTx is the workhorse for DeleteScope. It runs inside a write
// transaction so the preview is a consistent snapshot and a refused execution
// leaves no trace.
func deleteScopeInTx(conn *sqlite.Conn, scope string, dryRun bool) (DeleteScopeResult, error) {
	result := DeleteScopeResult{
		Scope:         scope,
		DryRun:        dryRun,
		StrandedTasks: []TaskRef{},
	}

	// A missing scope is an error — there is nothing to preview or delete.
	var found bool
	if err := QueryRow(conn,
		`SELECT 1 FROM things, json_each(things.scopes) je
		  WHERE je.value = ? LIMIT 1`,
		func(stmt *sqlite.Stmt) error {
			found = true
			return nil
		},
		scope,
	); err != nil {
		return result, fmt.Errorf("delete scope: check scope: %w", err)
	}
	if !found {
		return result, &ValidationError{
			Field:   "scope",
			Message: "scope not found in store: " + scope,
		}
	}

	type candidate struct {
		id     string
		title  string
		scopes []string
	}
	var candidates []candidate
	err := Query(conn,
		`SELECT id, title, scopes FROM things
		  WHERE EXISTS (SELECT 1 FROM json_each(things.scopes) WHERE value = ?)`,
		func(stmt *sqlite.Stmt) error {
			var c candidate
			c.id = stmt.ColumnText(0)
			c.title = stmt.ColumnText(1)
			if err := json.Unmarshal([]byte(stmt.ColumnText(2)), &c.scopes); err != nil {
				return fmt.Errorf("parse scopes for %s: %w", c.id, err)
			}
			candidates = append(candidates, c)
			return nil
		},
		scope,
	)
	if err != nil {
		return result, fmt.Errorf("delete scope: collect rows: %w", err)
	}

	var deletedIDs []string
	keptIDs := make(map[string]struct{}, len(candidates))
	for _, c := range candidates {
		distinct := make(map[string]struct{}, len(c.scopes))
		for _, s := range c.scopes {
			distinct[s] = struct{}{}
		}
		if len(distinct) == 1 {
			// Only this scope (even if duplicated) — the row is removed entirely.
			deletedIDs = append(deletedIDs, c.id)
			result.ThingsDeleted++
			continue
		}
		// Carries another scope too — strip the target and survive.
		keptIDs[c.id] = struct{}{}
		result.ThingsKept++
	}

	// Count live edges incident to any row that will be hard-deleted.
	if len(deletedIDs) > 0 {
		candidatesJSON, err := candidateIDJSON(deletedIDs)
		if err != nil {
			return result, fmt.Errorf("delete scope: marshal candidate ids: %w", err)
		}
		err = QueryRow(conn,
			`WITH candidates(id) AS (SELECT value FROM json_each(?))
			 SELECT COUNT(*) FROM edges_live
			  WHERE source_id IN (SELECT id FROM candidates)
			     OR target_id IN (SELECT id FROM candidates)`,
			func(stmt *sqlite.Stmt) error {
				result.EdgesSevered = int(stmt.ColumnInt64(0))
				return nil
			},
			candidatesJSON,
		)
		if err != nil {
			return result, fmt.Errorf("delete scope: count edges: %w", err)
		}
	}

	// Find live tasks that currently have a qualifying child_of parent but would
	// lose every such parent to the delete. Tasks that are themselves being
	// deleted are removed from the live set, so they cannot be stranded.
	if len(deletedIDs) > 0 {
		candidatesJSON, err := candidateIDJSON(deletedIDs)
		if err != nil {
			return result, fmt.Errorf("delete scope: marshal candidate ids: %w", err)
		}
		err = Query(conn,
			`WITH candidates(id) AS (SELECT value FROM json_each(?))
			 SELECT t.id, t.title FROM things_live t
			  WHERE t.type = `+sqlEnum(TypeTask)+`
			    AND t.status NOT IN (`+terminalStatusSQL+`)
			    AND t.id NOT IN (SELECT id FROM candidates)
			    AND EXISTS (
			          SELECT 1 FROM edges_live e
			          JOIN things_live p ON p.id = e.target_id
			           WHERE e.source_id = t.id
			             AND e.type = `+sqlEnum(EdgeTypeChildOf)+`
			             AND p.type IN (`+qualifyingParentSQL+`)
			             AND p.status NOT IN (`+terminalStatusSQL+`)
			        )
			    AND NOT EXISTS (
			          SELECT 1 FROM edges_live e
			          JOIN things_live p ON p.id = e.target_id
			           WHERE e.source_id = t.id
			             AND e.type = `+sqlEnum(EdgeTypeChildOf)+`
			             AND p.type IN (`+qualifyingParentSQL+`)
			             AND p.status NOT IN (`+terminalStatusSQL+`)
			             AND p.id NOT IN (SELECT id FROM candidates)
			        )
			  ORDER BY t.id`,
			func(stmt *sqlite.Stmt) error {
				result.StrandedTasks = append(result.StrandedTasks, TaskRef{
					ID:    stmt.ColumnText(0),
					Title: stmt.ColumnText(1),
				})
				return nil
			},
			candidatesJSON,
		)
		if err != nil {
			return result, fmt.Errorf("delete scope: find stranded tasks: %w", err)
		}
	}

	if dryRun || len(result.StrandedTasks) > 0 {
		if len(result.StrandedTasks) > 0 && !dryRun {
			return result, &TaskParentError{Tasks: result.StrandedTasks}
		}
		return result, nil
	}

	// Hard-delete the target-only rows. Owned rows cascade through the schema's
	// ON DELETE constraints.
	if len(deletedIDs) > 0 {
		candidatesJSON, err := candidateIDJSON(deletedIDs)
		if err != nil {
			return result, fmt.Errorf("delete scope: marshal candidate ids: %w", err)
		}
		if err := Exec(conn,
			`WITH candidates(id) AS (SELECT value FROM json_each(?))
			 DELETE FROM things WHERE id IN (SELECT id FROM candidates)`,
			candidatesJSON,
		); err != nil {
			return result, fmt.Errorf("delete scope: hard-delete: %w", err)
		}
	}

	// Strip the target from shared-scope rows, treating each scopes array as a
	// set and preserving the JSON-array invariant.
	if len(keptIDs) > 0 {
		nowMs := time.Now().UnixMilli()
		actor := provenance.CurrentActor()
		session := provenance.CurrentSession()
		for _, c := range candidates {
			if _, ok := keptIDs[c.id]; !ok {
				continue
			}
			seen := make(map[string]struct{}, len(c.scopes))
			updated := make([]string, 0, len(c.scopes))
			for _, s := range c.scopes {
				if s == scope {
					continue
				}
				if _, ok := seen[s]; ok {
					continue
				}
				seen[s] = struct{}{}
				updated = append(updated, s)
			}
			slices.Sort(updated)

			scopesJSON, err := jsonutil.Marshal(updated)
			if err != nil {
				return result, fmt.Errorf("delete scope: marshal scopes for %s: %w", c.id, err)
			}
			if err := Exec(conn,
				`UPDATE things
				    SET scopes = ?, updated_at = ?, updated_by = ?, updated_session = ?
				  WHERE id = ?`,
				string(scopesJSON), nowMs, actor, session, c.id,
			); err != nil {
				return result, fmt.Errorf("delete scope: update scopes for %s: %w", c.id, err)
			}
		}
	}

	return result, nil
}

// candidateIDJSON returns ids as a JSON array string so a SQL query can bind the
// whole candidate set as one value and use it through a json_each CTE. This
// avoids the SQLite host-parameter limit that a large IN (...) placeholder list
// can hit.
func candidateIDJSON(ids []string) (string, error) {
	b, err := json.Marshal(ids)
	if err != nil {
		return "", err
	}
	return string(b), nil
}
