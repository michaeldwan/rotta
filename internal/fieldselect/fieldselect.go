// Package fieldselect parses --fields flag values and projects JSON-shaped
// values down to the requested fields.
//
// A selector is a comma-separated list of dotted paths, e.g.
// "id,title,properties.custom_key,edges.outgoing". The literal "all" disables
// projection and is reported via Selector.All.
//
// Projection is shape-preserving: requesting "properties.custom_key" yields
// {"properties":{"custom_key":...}} in the output, with the rest of properties
// omitted. Missing paths are silently skipped (a property that isn't set on
// a particular thing is not an error). Unknown top-level fields are caught
// by Validate against a per-command AllowSet.
package fieldselect

import (
	"bytes"
	"encoding/json"
	"maps"
	"slices"
	"strings"

	"github.com/michaeldwan/things/internal/jsonutil"
	"github.com/michaeldwan/things/internal/thingserr"
)

// Selector is a parsed --fields value.
type Selector struct {
	All   bool       // true when the input was "all"; no projection applied
	Paths [][]string // dotted paths split into segments
}

// Parse splits a --fields value into a Selector. Empty input returns a
// zero Selector (no paths, not All) — callers decide what to do with that
// (typically: apply a per-command default).
func Parse(raw string) (Selector, error) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return Selector{}, nil
	}
	if raw == "all" {
		return Selector{All: true}, nil
	}
	parts := strings.Split(raw, ",")
	paths := make([][]string, 0, len(parts))
	for _, p := range parts {
		p = strings.TrimSpace(p)
		if p == "" {
			return Selector{}, &thingserr.ValidationError{
				Field: "fields", Message: "empty field name",
			}
		}
		segs := strings.Split(p, ".")
		if slices.Contains(segs, "") {
			return Selector{}, &thingserr.ValidationError{
				Field: "fields", Message: "empty path segment in " + p,
			}
		}
		paths = append(paths, segs)
	}
	return Selector{Paths: paths}, nil
}

// Paths builds a Selector from pre-validated dotted paths. For callers
// constructing defaults at package init where running through Parse (and
// its error path) would be noise.
func Paths(paths ...string) Selector {
	out := Selector{Paths: make([][]string, len(paths))}
	for i, p := range paths {
		out.Paths[i] = strings.Split(p, ".")
	}
	return out
}

// Project copies the selected paths from src into a new map. Missing paths
// are silently skipped. When s.All is true the input is returned unchanged.
func (s Selector) Project(src map[string]any) map[string]any {
	if s.All {
		return src
	}
	dst := map[string]any{}
	for _, path := range s.Paths {
		copyPath(src, dst, path)
	}
	return dst
}

func copyPath(src, dst map[string]any, path []string) {
	if len(path) == 0 {
		return
	}
	key := path[0]
	if len(path) == 1 {
		if v, ok := src[key]; ok {
			dst[key] = v
		}
		return
	}
	sub, ok := src[key].(map[string]any)
	if !ok {
		return
	}
	dsub, _ := dst[key].(map[string]any)
	if dsub == nil {
		dsub = map[string]any{}
	}
	copyPath(sub, dsub, path[1:])
	if len(dsub) > 0 {
		dst[key] = dsub
	}
}

// AllowSet describes the field names a command will accept in --fields.
// Top is the set of exact top-level field names (e.g. "id", "properties").
// Prefixes lists dotted prefixes (e.g. "properties.", "edges.") under which
// any further path is accepted — used for free-form maps like properties and
// edges.
type AllowSet struct {
	Top      map[string]bool
	Prefixes []string
}

// With returns a copy of a with extra top-level fields allowed.
func (a AllowSet) With(extra ...string) AllowSet {
	top := make(map[string]bool, len(a.Top)+len(extra))
	maps.Copy(top, a.Top)
	for _, e := range extra {
		top[e] = true
	}
	return AllowSet{Top: top, Prefixes: a.Prefixes}
}

// Validate returns a ValidationError if any path is not permitted by allowed.
// Selector.All is always valid.
func (s Selector) Validate(allowed AllowSet) error {
	if s.All {
		return nil
	}
	for _, path := range s.Paths {
		if !allowed.permits(path) {
			return &thingserr.ValidationError{
				Field:   "fields",
				Message: allowed.unknownFieldMessage(path),
			}
		}
	}
	return nil
}

// unknownFieldMessage builds the error for a rejected path. When the path is a
// single top-level name and this AllowSet accepts free-form "properties." keys,
// it appends a hint that the name may belong under properties — catching the
// common `foo` -> `properties.foo` slip. Property keys are free-form, so the
// hint fires for any single-segment miss (properties.<key> is always a valid
// projection path); it points at a form that would validate, and never makes the
// bare name itself valid.
func (a AllowSet) unknownFieldMessage(path []string) string {
	joined := strings.Join(path, ".")
	if len(path) == 1 && slices.Contains(a.Prefixes, "properties.") {
		return "unknown field: " + joined + " (did you mean properties." + joined + "?)"
	}
	return "unknown field: " + joined
}

func (a AllowSet) permits(path []string) bool {
	if len(path) == 1 && a.Top[path[0]] {
		return true
	}
	joined := strings.Join(path, ".")
	for _, pre := range a.Prefixes {
		if strings.HasPrefix(joined, pre) {
			return true
		}
	}
	return false
}

// ToMap round-trips v through JSON into a generic map so Project can narrow it
// without coupling to v's concrete type. Cost: one marshal + unmarshal per row.
func ToMap(v any) (map[string]any, error) {
	b, err := jsonutil.Marshal(v)
	if err != nil {
		return nil, err
	}
	var m map[string]any
	if err := json.Unmarshal(b, &m); err != nil {
		return nil, err
	}
	return m, nil
}

// KeyOrder fixes the top-level key order on projected output, so the leading
// keys an agent scans (id/title/...) land first in the emitted JSON. Keys not
// in the order sort alphabetically after the ranked ones. Construct it once
// with NewKeyOrder from a domain key list; it is read-only and safe to share.
type KeyOrder struct {
	rank map[string]int
}

// NewKeyOrder builds a KeyOrder ranking keys by their position in order.
func NewKeyOrder(order []string) KeyOrder {
	rank := make(map[string]int, len(order))
	for i, k := range order {
		rank[k] = i
	}
	return KeyOrder{rank: rank}
}

// Apply walks v and rewraps every map[string]any as an orderedMap bound to this
// KeyOrder, so nested nodes (tree children, detail siblings) also marshal in
// canonical order.
func (ko KeyOrder) Apply(v any) any {
	switch x := v.(type) {
	case map[string]any:
		out := &orderedMap{order: ko, m: make(map[string]any, len(x))}
		for k, vv := range x {
			out.m[k] = ko.Apply(vv)
		}
		return out
	case []map[string]any:
		out := make([]any, len(x))
		for i, m := range x {
			out[i] = ko.Apply(m)
		}
		return out
	case []any:
		for i, e := range x {
			x[i] = ko.Apply(e)
		}
		return x
	default:
		return v
	}
}

// orderedMap is a map[string]any that marshals its keys in its KeyOrder's rank.
type orderedMap struct {
	m     map[string]any
	order KeyOrder
}

func (om *orderedMap) MarshalJSON() ([]byte, error) {
	rank := om.order.rank
	ranked := make([]string, 0, len(om.m))
	rest := make([]string, 0, len(om.m))
	for k := range om.m {
		if _, ok := rank[k]; ok {
			ranked = append(ranked, k)
		} else {
			rest = append(rest, k)
		}
	}
	slices.SortFunc(ranked, func(a, b string) int { return rank[a] - rank[b] })
	slices.Sort(rest)

	var buf bytes.Buffer
	buf.WriteByte('{')
	write := func(i int, k string) error {
		if i > 0 {
			buf.WriteByte(',')
		}
		kb, err := jsonutil.Marshal(k)
		if err != nil {
			return err
		}
		buf.Write(kb)
		buf.WriteByte(':')
		vb, err := jsonutil.Marshal(om.m[k])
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
