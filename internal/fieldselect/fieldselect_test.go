package fieldselect

import (
	"encoding/json"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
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
		{"dotted", "properties.priority", false, [][]string{{"properties", "priority"}}, false},
		{"mixed", "id, properties.priority , unblocks", false, [][]string{{"id"}, {"properties", "priority"}, {"unblocks"}}, false},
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
		"status": "observed",
		"properties": {"priority": "high", "type": "task", "seq": 100},
		"edges": {"outgoing": {"child_of": ["xyz"]}}
	}`)

	tests := []struct {
		name string
		sel  string
		want string
	}{
		{"top-level", "id,title", `{"id":"abc","title":"T"}`},
		{"dotted", "id,properties.priority", `{"id":"abc","properties":{"priority":"high"}}`},
		{"multi-property", "properties.priority,properties.type", `{"properties":{"priority":"high","type":"task"}}`},
		{"whole properties", "properties", `{"properties":{"priority":"high","seq":100,"type":"task"}}`},
		{"missing property", "id,properties.area", `{"id":"abc"}`},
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
		{"properties subkey", "properties.priority", false},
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

func TestAllowSetWith(t *testing.T) {
	base := AllowSet{Top: map[string]bool{"id": true}, Prefixes: []string{"properties."}}
	extended := base.With("unblocks", "children")
	assert.True(t, extended.Top["id"], "With did not preserve+extend Top: %v", extended.Top)
	assert.True(t, extended.Top["unblocks"], "With did not preserve+extend Top: %v", extended.Top)
	assert.True(t, extended.Top["children"], "With did not preserve+extend Top: %v", extended.Top)
	assert.False(t, base.Top["unblocks"], "With mutated base AllowSet")
}

func mustJSON(s string) map[string]any {
	var out map[string]any
	if err := json.Unmarshal([]byte(s), &out); err != nil {
		panic(err)
	}
	return out
}
