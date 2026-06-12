package fieldselect

import (
	"encoding/json"
	"reflect"
	"testing"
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
			if (err != nil) != tt.wantErr {
				t.Fatalf("Parse(%q) err=%v wantErr=%v", tt.in, err, tt.wantErr)
			}
			if err != nil {
				return
			}
			if sel.All != tt.wantAll {
				t.Errorf("All=%v want %v", sel.All, tt.wantAll)
			}
			if !reflect.DeepEqual(sel.Paths, tt.want) {
				t.Errorf("Paths=%v want %v", sel.Paths, tt.want)
			}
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
			if err != nil {
				t.Fatal(err)
			}
			got := sel.Project(src)
			gotJSON, _ := json.Marshal(got)
			want := mustJSON(tt.want)
			wantJSON, _ := json.Marshal(want)
			if string(gotJSON) != string(wantJSON) {
				t.Errorf("got %s\nwant %s", gotJSON, wantJSON)
			}
		})
	}
}

func TestProjectAll(t *testing.T) {
	src := mustJSON(`{"id":"a","title":"t"}`)
	sel := Selector{All: true}
	got := sel.Project(src)
	if !reflect.DeepEqual(got, src) {
		t.Errorf("All projection must return input unchanged; got %v", got)
	}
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
			if err != nil {
				t.Fatal(err)
			}
			err = sel.Validate(allowed)
			if (err != nil) != tt.wantErr {
				t.Errorf("Validate(%q) err=%v wantErr=%v", tt.in, err, tt.wantErr)
			}
		})
	}
}

func TestAllowSetWith(t *testing.T) {
	base := AllowSet{Top: map[string]bool{"id": true}, Prefixes: []string{"properties."}}
	extended := base.With("unblocks", "children")
	if !extended.Top["id"] || !extended.Top["unblocks"] || !extended.Top["children"] {
		t.Errorf("With did not preserve+extend Top: %v", extended.Top)
	}
	if base.Top["unblocks"] {
		t.Error("With mutated base AllowSet")
	}
}

func mustJSON(s string) map[string]any {
	var out map[string]any
	if err := json.Unmarshal([]byte(s), &out); err != nil {
		panic(err)
	}
	return out
}
