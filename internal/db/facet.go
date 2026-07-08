package db

import (
	"encoding/json"
	"fmt"
	"slices"
	"sort"
	"time"

	"zombiezen.com/go/sqlite"

	"github.com/michaeldwan/things/internal/jsonutil"
	"github.com/michaeldwan/things/internal/provenance"
)

// Facet declares a property key as spine: groupable, filterable, surfaced in
// distribution views. Values stay freeform on the properties table.
type Facet struct {
	Key          string `json:"key"`
	MultiValue   bool   `json:"multi_value"`
	AutoPopulate string `json:"auto_populate,omitempty"`
	CreatedAt    string `json:"created_at,omitempty"`
	UpdatedAt    string `json:"updated_at,omitempty"`
	UpdatedBy    string `json:"updated_by,omitempty"`
}

const facetColumns = "key, multi_value, auto_populate, created_at, updated_at, updated_by"

func scanFacet(stmt *sqlite.Stmt) Facet {
	return Facet{
		Key:          stmt.ColumnText(0),
		MultiValue:   stmt.ColumnInt64(1) != 0,
		AutoPopulate: stmt.ColumnText(2),
		CreatedAt:    FormatMS(stmt.ColumnInt64(3)),
		UpdatedAt:    FormatMS(stmt.ColumnInt64(4)),
		UpdatedBy:    stmt.ColumnText(5),
	}
}

func ListFacets(conn *sqlite.Conn) ([]Facet, error) {
	var out []Facet
	err := Query(conn,
		"SELECT "+facetColumns+" FROM facets WHERE deleted_at IS NULL ORDER BY key",
		func(stmt *sqlite.Stmt) error {
			out = append(out, scanFacet(stmt))
			return nil
		},
	)
	if err != nil {
		return nil, fmt.Errorf("list facets: %w", err)
	}
	return out, nil
}

// GetFacet returns the declaration for key. ok=false means the key is not a
// declared facet — that's a normal query result, not a NotFoundError, because
// callers check this to decide whether a property is spine.
func GetFacet(conn *sqlite.Conn, key string) (Facet, bool, error) {
	var f Facet
	found := false
	err := QueryRow(conn,
		"SELECT "+facetColumns+" FROM facets WHERE key = ? AND deleted_at IS NULL",
		func(stmt *sqlite.Stmt) error {
			f = scanFacet(stmt)
			found = true
			return nil
		},
		key,
	)
	if err != nil {
		return Facet{}, false, fmt.Errorf("get facet %q: %w", key, err)
	}
	return f, found, nil
}

// DeclareFacet inserts a facet declaration. Idempotent on key: declaring a
// live row is a no-op (existing shape preserved, no error). Declaring a
// tombstoned key resurrects it with the new shape — the same pattern
// SetProperty uses to revive soft-deleted properties.
func DeclareFacet(conn *sqlite.Conn, f Facet) error {
	if f.Key == "" {
		return &ValidationError{Field: "key", Message: "required"}
	}
	nowMs := time.Now().UnixMilli()
	actor := provenance.CurrentActor()
	var auto any
	if f.AutoPopulate != "" {
		auto = f.AutoPopulate
	}
	multi := 0
	if f.MultiValue {
		multi = 1
	}
	err := Exec(conn,
		`INSERT INTO facets (key, multi_value, auto_populate, created_at, updated_at, updated_by, deleted_at, deleted_by)
		 VALUES (?, ?, ?, ?, ?, ?, NULL, NULL)
		 ON CONFLICT (key) DO UPDATE SET
		   multi_value   = excluded.multi_value,
		   auto_populate = excluded.auto_populate,
		   updated_at    = excluded.updated_at,
		   updated_by    = excluded.updated_by,
		   deleted_at    = NULL,
		   deleted_by    = NULL
		 WHERE facets.deleted_at IS NOT NULL`,
		f.Key, multi, auto, nowMs, nowMs, actor,
	)
	if err != nil {
		return fmt.Errorf("declare facet %q: %w", f.Key, err)
	}
	return nil
}

// FacetBucket is one row in a facet distribution: a value and how many times
// it appears across live properties for the facet's key. The unset bucket
// uses a JSON null Value and counts things missing the facet entirely.
type FacetBucket struct {
	Value json.RawMessage `json:"value"`
	Count int             `json:"count"`
}

// FacetDistribution computes per-value occurrence counts for a declared facet,
// plus the count of things missing the facet (returned as Unset). Buckets are
// sorted count desc, then value asc by canonical JSON.
//
// Multi-value facets: each element of each array contributes to its own bucket;
// a thing with N values is counted N times across buckets but only once
// toward the "has value" side of the unset tally. Empty arrays and JSON null
// values count as unset.
//
// Returns a NotFoundError when key is not declared so callers can branch on
// the not_found code without parsing strings.
//
// Things with a JSON-null value (or, for multi-value facets, an array of only
// nulls or an empty array) count as unset — same as no property row at all.
// Single-value properties with non-null deleted rows are excluded by the SQL
// filter.
func FacetDistribution(conn *sqlite.Conn, key string) (buckets []FacetBucket, unset int, err error) {
	facet, ok, err := GetFacet(conn, key)
	if err != nil {
		return nil, 0, err
	}
	if !ok {
		return nil, 0, &NotFoundError{Kind: KindFacet, ID: key}
	}

	var totalThings int
	if err := QueryRow(conn, "SELECT COUNT(*) FROM things_live", func(stmt *sqlite.Stmt) error {
		totalThings = int(stmt.ColumnInt64(0))
		return nil
	}); err != nil {
		return nil, 0, fmt.Errorf("distribute facet %q: %w", key, err)
	}

	counts := map[string]int{}
	rawByKey := map[string]json.RawMessage{}
	thingsWithValue := map[string]struct{}{}

	add := func(thingID string, el json.RawMessage) {
		thingsWithValue[thingID] = struct{}{}
		k := string(el)
		counts[k]++
		if _, exists := rawByKey[k]; !exists {
			rawByKey[k] = slices.Clone(el)
		}
	}

	err = Query(conn,
		`SELECT p.thing_id, p.value FROM properties p
		 JOIN things_live t ON t.id = p.thing_id
		 WHERE p.key = ? AND p.deleted_at IS NULL`,
		func(stmt *sqlite.Stmt) error {
			thingID := stmt.ColumnText(0)
			raw := json.RawMessage(stmt.ColumnText(1))
			if facet.MultiValue {
				var arr []json.RawMessage
				if err := json.Unmarshal(raw, &arr); err != nil {
					// Multi-value facets must be arrays. A non-array stored value
					// means a write path skipped the multi-value normalization;
					// surface it rather than silently dropping the thing.
					return fmt.Errorf("thing %s: value for multi-value facet is not an array: %w", thingID, err)
				}
				for _, el := range arr {
					if jsonutil.IsNull(el) {
						continue
					}
					add(thingID, el)
				}
				return nil
			}
			if jsonutil.IsNull(raw) {
				return nil
			}
			add(thingID, raw)
			return nil
		},
		key,
	)
	if err != nil {
		return nil, 0, fmt.Errorf("distribute facet %q: %w", key, err)
	}

	buckets = make([]FacetBucket, 0, len(counts))
	for k, c := range counts {
		buckets = append(buckets, FacetBucket{Value: rawByKey[k], Count: c})
	}
	sort.Slice(buckets, func(i, j int) bool {
		if buckets[i].Count != buckets[j].Count {
			return buckets[i].Count > buckets[j].Count
		}
		return string(buckets[i].Value) < string(buckets[j].Value)
	})

	unset = totalThings - len(thingsWithValue)
	return buckets, unset, nil
}

// UndeclareFacet soft-deletes the declaration by stamping deleted_at. The
// tombstone is required so the undeclare propagates to peer machines via
// LWW sync. Property values on things are untouched.
func UndeclareFacet(conn *sqlite.Conn, key string) error {
	if key == "" {
		return &ValidationError{Field: "key", Message: "required"}
	}
	nowMs := time.Now().UnixMilli()
	actor := provenance.CurrentActor()
	err := Exec(conn,
		`UPDATE facets SET deleted_at = ?, deleted_by = ?, updated_at = ?, updated_by = ?
		 WHERE key = ? AND deleted_at IS NULL`,
		nowMs, actor, nowMs, actor, key,
	)
	if err != nil {
		return fmt.Errorf("undeclare facet %q: %w", key, err)
	}
	return nil
}
