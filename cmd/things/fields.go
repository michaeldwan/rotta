package main

import (
	"bytes"
	"encoding/json"
	"sort"

	"github.com/michaeldwan/things/internal/fieldselect"
)

// Keep Top in sync with db.Thing's JSON tags. Property and edge sub-keys are
// free-form, hence the Prefixes.
var thingAllowed = fieldselect.AllowSet{
	Top: map[string]bool{
		"id":               true,
		"title":            true,
		"body":             true,
		"status":           true,
		"effective_status": true,
		"type":             true,
		"subtype":          true,
		"outcome":          true,
		"conditions":       true,
		"created_at":       true,
		"updated_at":       true,
		"updated_by":       true,
		"properties":       true,
		"edges":            true,
	},
	Prefixes: []string{"properties.", "edges."},
}

var (
	readyAllowed = thingAllowed.With("unblocks")
	// tree's --fields narrows per-node fields only; children is structural and
	// always rendered, so it's deliberately not a selectable field here.
	treeAllowed = thingAllowed

	// baseDefaults is the compact field set every list-shaped command starts
	// from. Per-command defaults extend it with their synthetic fields.
	// effective_status is not in base because tree currently doesn't attach
	// it on child nodes; list and ready opt in explicitly.
	baseDefaults  = []string{"id", "title", "status", "type", "subtype", "properties.priority", "properties.area"}
	listDefaults  = fieldselect.Paths(append(append([]string{}, baseDefaults...), "effective_status")...)
	readyDefaults = fieldselect.Paths(append(append([]string{}, baseDefaults...), "effective_status", "unblocks")...)
	treeDefaults  = fieldselect.Paths(baseDefaults...)
)

func resolveSelector(flagValue string, allowed fieldselect.AllowSet, def fieldselect.Selector) (fieldselect.Selector, error) {
	sel, err := fieldselect.Parse(flagValue)
	if err != nil {
		return fieldselect.Selector{}, err
	}
	if !sel.All && len(sel.Paths) == 0 {
		return def, nil
	}
	if err := sel.Validate(allowed); err != nil {
		return fieldselect.Selector{}, err
	}
	return sel, nil
}

// Round-tripping through JSON keeps the projection engine decoupled from
// db.Thing's concrete shape. Cost: one marshal + unmarshal per row.
func toJSONMap(v any) (map[string]any, error) {
	b, err := json.Marshal(v)
	if err != nil {
		return nil, err
	}
	var m map[string]any
	if err := json.Unmarshal(b, &m); err != nil {
		return nil, err
	}
	return m, nil
}

// canonicalKeyOrder fixes the top-level key order on output so id/title land
// first when an agent scans NDJSON. Keys not listed sort alphabetically after.
var canonicalKeyOrder = []string{
	"id", "title", "status", "effective_status", "type", "subtype", "body",
	"outcome", "conditions",
	"properties", "edges",
	"created_at", "updated_at", "updated_by",
	"unblocks", "children",
	"comments", "inherited_context", "siblings",
	// log entries
	"kind", "created_by", "op", "subject_kind",
	"thing_id", "edge_source_id", "edge_target_id", "edge_type",
	"message", "note_type", "note_status", "note_title", "note_body",
	"diff", "context",
}

// canonicalRank is a lookup of position in canonicalKeyOrder; unranked keys
// get a sentinel that sorts after all ranked keys. Computed once at init so
// orderedMap.MarshalJSON doesn't do an O(n) scan per key per row.
var canonicalRank = func() map[string]int {
	out := make(map[string]int, len(canonicalKeyOrder))
	for i, k := range canonicalKeyOrder {
		out[k] = i
	}
	return out
}()

type orderedMap map[string]any

func (m orderedMap) MarshalJSON() ([]byte, error) {
	ranked := make([]string, 0, len(m))
	rest := make([]string, 0, len(m))
	for k := range m {
		if _, ok := canonicalRank[k]; ok {
			ranked = append(ranked, k)
		} else {
			rest = append(rest, k)
		}
	}
	sort.Slice(ranked, func(i, j int) bool { return canonicalRank[ranked[i]] < canonicalRank[ranked[j]] })
	sort.Strings(rest)

	var buf bytes.Buffer
	buf.WriteByte('{')
	write := func(i int, k string) error {
		if i > 0 {
			buf.WriteByte(',')
		}
		kb, err := json.Marshal(k)
		if err != nil {
			return err
		}
		buf.Write(kb)
		buf.WriteByte(':')
		vb, err := json.Marshal(m[k])
		if err != nil {
			return err
		}
		buf.Write(vb)
		return nil
	}
	for i, k := range ranked {
		if err := write(i, k); err != nil {
			return nil, err
		}
	}
	for i, k := range rest {
		if err := write(len(ranked)+i, k); err != nil {
			return nil, err
		}
	}
	buf.WriteByte('}')
	return buf.Bytes(), nil
}

// orderize walks v and rewraps map[string]any as orderedMap so nested nodes
// (tree children, show siblings) also marshal in canonical order.
func orderize(v any) any {
	switch x := v.(type) {
	case map[string]any:
		out := orderedMap{}
		for k, vv := range x {
			out[k] = orderize(vv)
		}
		return out
	case []map[string]any:
		out := make([]any, len(x))
		for i, m := range x {
			out[i] = orderize(m)
		}
		return out
	case []any:
		for i, e := range x {
			x[i] = orderize(e)
		}
		return x
	default:
		return v
	}
}
