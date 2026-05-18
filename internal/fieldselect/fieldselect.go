// Package fieldselect parses --fields flag values and projects JSON-shaped
// values down to the requested fields.
//
// A selector is a comma-separated list of dotted paths, e.g.
// "id,title,properties.priority,edges.outgoing". The literal "all" disables
// projection and is reported via Selector.All.
//
// Projection is shape-preserving: requesting "properties.priority" yields
// {"properties":{"priority":...}} in the output, with the rest of properties
// omitted. Missing paths are silently skipped (a property that isn't set on
// a particular thing is not an error). Unknown top-level fields are caught
// by Validate against a per-command AllowSet.
package fieldselect

import (
	"maps"
	"slices"
	"strings"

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

// Includes reports whether the selector requests the given top-level field
// (or all fields). Used by callers that need to conditionally compute a
// field — e.g. tree's children, which is structural and not a thing field.
func (s Selector) Includes(field string) bool {
	if s.All {
		return true
	}
	return slices.ContainsFunc(s.Paths, func(p []string) bool {
		return len(p) == 1 && p[0] == field
	})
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
				Message: "unknown field: " + strings.Join(path, "."),
			}
		}
	}
	return nil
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
