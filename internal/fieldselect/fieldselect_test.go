package fieldselect

import (
	"encoding/json"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/michaeldwan/things/internal/jsonutil"
)

func TestParse(t *testing.T) {
	tests := []struct {
		name    string
		in      string
		wantAll bool
		want    [][]string
		wantErr bool
	}{
		{"empty", "", false, nil, false},
		{"all", "all", true, nil, false},
		{"single", "id", false, [][]string{{"id"}}, false},
		{"multi", "id,title,status", false, [][]string{{"id"}, {"title"}, {"status"}}, false},
		{"dotted", "properties.area", false, [][]string{{"properties", "area"}}, false},
		{"mixed", "id, properties.area , unblocks", false, [][]string{{"id"}, {"properties", "area"}, {"unblocks"}}, false},
		{"empty segment", "id,,title", false, nil, true},
		{"trailing dot", "properties.", false, nil, true},
		{"leading dot", ".id", false, nil, true},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			sel, err := Parse(tt.in)
			if tt.wantErr {
				require.Error(t, err, "Parse(%q)", tt.in)
				return
			}
			require.NoError(t, err, "Parse(%q)", tt.in)
			assert.Equal(t, tt.wantAll, sel.All, "All")
			assert.Equal(t, tt.want, sel.Paths, "Paths")
		})
	}
}

func TestProject(t *testing.T) {
	src := mustJSON(`{
		"id": "abc",
		"title": "T",
		"body": "B",
		"status": "open",
		"properties": {"area": "cli", "label": "task", "rank": 100},
		"edges": {"outgoing": {"child_of": ["xyz"]}}
	}`)

	tests := []struct {
		name string
		sel  string
		want string
	}{
		{"top-level", "id,title", `{"id":"abc","title":"T"}`},
		{"dotted", "id,properties.area", `{"id":"abc","properties":{"area":"cli"}}`},
		{"multi-property", "properties.area,properties.label", `{"properties":{"area":"cli","label":"task"}}`},
		{"whole properties", "properties", `{"properties":{"area":"cli","label":"task","rank":100}}`},
		{"missing property", "id,properties.owner", `{"id":"abc"}`},
		{"nested edge", "edges.outgoing", `{"edges":{"outgoing":{"child_of":["xyz"]}}}`},
		{"missing top", "id,nonexistent", `{"id":"abc"}`},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			sel, err := Parse(tt.sel)
			require.NoError(t, err)
			got := sel.Project(src)
			assert.Equal(t, mustJSON(tt.want), got)
		})
	}
}

func TestProjectAll(t *testing.T) {
	src := mustJSON(`{"id":"a","title":"t"}`)
	sel := Selector{All: true}
	got := sel.Project(src)
	assert.Equal(t, src, got, "All projection must return input unchanged")
}

func TestValidate(t *testing.T) {
	allowed := AllowSet{
		Top:      map[string]bool{"id": true, "title": true, "properties": true, "edges": true, "unblocks": true},
		Prefixes: []string{"properties.", "edges."},
	}

	tests := []struct {
		name    string
		in      string
		wantErr bool
	}{
		{"top allowed", "id,title", false},
		{"properties whole", "properties", false},
		{"properties subkey", "properties.area", false},
		{"properties free-form", "properties.anything_at_all", false},
		{"edges subkey", "edges.outgoing", false},
		{"edges deep", "edges.outgoing.child_of", false},
		{"unblocks", "unblocks", false},
		{"unknown top", "nonexistent", true},
		{"unknown prefix", "weird.subkey", true},
		{"all bypasses validation", "all", false},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			sel, err := Parse(tt.in)
			require.NoError(t, err)
			err = sel.Validate(allowed)
			if tt.wantErr {
				assert.Error(t, err, "Validate(%q)", tt.in)
			} else {
				assert.NoError(t, err, "Validate(%q)", tt.in)
			}
		})
	}
}

// An unknown single top-level name gets a properties.<key> hint when the
// AllowSet accepts free-form property keys — the common `area` -> `properties.area`
// slip. The hint never makes the bare name valid; validation still fails.
func TestValidateUnknownFieldPropertyHint(t *testing.T) {
	withProps := AllowSet{
		Top:      map[string]bool{"id": true},
		Prefixes: []string{"properties.", "edges."},
	}
	noProps := AllowSet{Top: map[string]bool{"id": true}}

	sel, err := Parse("area")
	require.NoError(t, err)

	err = sel.Validate(withProps)
	require.Error(t, err)
	assert.Contains(t, err.Error(), "unknown field: area")
	assert.Contains(t, err.Error(), "did you mean properties.area?")

	// No properties. prefix -> no hint, just the bare unknown-field error.
	err = sel.Validate(noProps)
	require.Error(t, err)
	assert.Contains(t, err.Error(), "unknown field: area")
	assert.NotContains(t, err.Error(), "did you mean")

	// A dotted (multi-segment) unknown path isn't a plausible property key, so
	// it gets no hint.
	dotted, err := Parse("weird.subkey")
	require.NoError(t, err)
	err = dotted.Validate(withProps)
	require.Error(t, err)
	assert.NotContains(t, err.Error(), "did you mean")
}

func TestAllowSetWith(t *testing.T) {
	base := AllowSet{Top: map[string]bool{"id": true}, Prefixes: []string{"properties."}}
	extended := base.With("unblocks", "children")
	assert.True(t, extended.Top["id"], "With did not preserve+extend Top: %v", extended.Top)
	assert.True(t, extended.Top["unblocks"], "With did not preserve+extend Top: %v", extended.Top)
	assert.True(t, extended.Top["children"], "With did not preserve+extend Top: %v", extended.Top)
	assert.False(t, base.Top["unblocks"], "With mutated base AllowSet")
}

func TestToMap(t *testing.T) {
	type row struct {
		ID    string `json:"id"`
		Title string `json:"title"`
		Empty string `json:"empty,omitempty"`
	}
	m, err := ToMap(row{ID: "a", Title: "t"})
	require.NoError(t, err)
	assert.Equal(t, map[string]any{"id": "a", "title": "t"}, m)
}

func TestKeyOrderMarshalsRankedFirstThenAlphabetical(t *testing.T) {
	ko := NewKeyOrder([]string{"id", "title", "status"})
	// zzz and body are unranked, so they sort alphabetically after the ranked keys.
	v := map[string]any{
		"status": "ready", "zzz": 1, "id": "x", "body": "b", "title": "t",
		"children": []map[string]any{{"zzz": 1, "id": "child"}},
	}
	b, err := json.Marshal(ko.Apply(v))
	require.NoError(t, err)
	// Ranked keys (id, title, status) lead in rank order; the unranked rest
	// (body, children, zzz) follow alphabetically — including inside the nested
	// child node, proving Apply recurses.
	want := `{"id":"x","title":"t","status":"ready","body":"b","children":[{"id":"child","zzz":1}],"zzz":1}`
	assert.JSONEq(t, want, string(b))
	assert.Equal(t, want, string(b), "key order, not just key set")
}

func TestKeyOrderDoesNotEscapeHTML(t *testing.T) {
	got, err := jsonutil.Marshal(NewKeyOrder([]string{"value"}).Apply(map[string]any{"value": "<&>"}))
	require.NoError(t, err)
	assert.Equal(t, `{"value":"<&>"}`, string(got))
}

func mustJSON(s string) map[string]any {
	var out map[string]any
	if err := json.Unmarshal([]byte(s), &out); err != nil {
		panic(err)
	}
	return out
}
