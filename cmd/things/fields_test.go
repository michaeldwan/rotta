package main

import (
	"encoding/json"
	"reflect"
	"strings"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/michaeldwan/things/internal/db"
	"github.com/michaeldwan/things/internal/fieldselect"
	"github.com/michaeldwan/things/internal/schema"
	"github.com/michaeldwan/things/internal/view"
)

// paths flattens a Selector's dotted paths back to strings for comparison.
func paths(sel fieldselect.Selector) []string {
	out := make([]string, len(sel.Paths))
	for i, p := range sel.Paths {
		out[i] = strings.Join(p, ".")
	}
	return out
}

// slim is the only projecting named set (all skips projection) — the smallest
// confirmation shape per result type. Proven for thing, edge, and comment shapes.
func TestNamedFieldSetsExpand(t *testing.T) {
	tests := []struct {
		name string
		raw  string
		sets projectionSets
		want []string
	}{
		{"thing slim", "slim", listSets, []string{"id", "title", "status"}},
		{"edge slim", "slim", edgeSets, []string{"source_id", "target_id", "type"}},
		{"comment slim", "slim", commentSets, []string{"id", "thing_id", "body"}},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			sel, err := resolveSelector(tt.raw, tt.sets)
			require.NoError(t, err)
			assert.False(t, sel.All, "named slim projects, not All")
			assert.Equal(t, tt.want, paths(sel))
		})
	}
}

// The working view: list/ready/tree default to
// id,title,status,frontier,claimed,stale,type,subtype plus each
// command's synthetic column, with properties.area dropped.
func TestWorkingViewDefaults(t *testing.T) {
	base := []string{"id", "title", "status", "frontier", "claimed", "stale", "type", "subtype"}
	tests := []struct {
		name string
		sets projectionSets
		want []string
	}{
		{"tree is the bare working view", treeSets, base},
		{"list adds updated_identity", listSets, append(append([]string{}, base...), "updated_identity")},
		{"ready adds unblocks and claim details", readySets, append(append([]string{}, base...), "unblocks", "session", "claimed_at")},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			def, err := resolveSelector("", tt.sets)
			require.NoError(t, err)
			got := paths(def)
			assert.Equal(t, tt.want, got)
			assert.Contains(t, got, "type", "the authored type is part of the scan view")
			assert.NotContains(t, got, "properties.area", "properties.area is dropped from the default")
		})
	}
}

// `all` still skips projection; explicit dotted lists still validate and pass
// through unchanged; the retired `compact` name is now an unknown field.
func TestResolveSelectorAllAndExplicit(t *testing.T) {
	all, err := resolveSelector("all", listSets)
	require.NoError(t, err)
	assert.True(t, all.All)

	explicit, err := resolveSelector("id,properties.area", listSets)
	require.NoError(t, err)
	assert.Equal(t, []string{"id", "properties.area"}, paths(explicit))

	_, err = resolveSelector("bogus", listSets)
	require.Error(t, err)
	assert.Contains(t, err.Error(), "unknown field: bogus")

	// compact is no longer a named set; it fails validation like any other
	// unknown single-segment field.
	_, err = resolveSelector("compact", listSets)
	require.Error(t, err)
	assert.Contains(t, err.Error(), "unknown field: compact")
}

// projectRecord is the single projection entry point the mutation/apply leaves
// consume. It shapes a db.Thing, db.Edge, or db.Comment through the resolved
// selector and returns a canonically-ordered map ready to encode.
func TestProjectRecord(t *testing.T) {
	t.Run("thing", func(t *testing.T) {
		sel, err := resolveSelector("slim", listSets)
		require.NoError(t, err)
		out, err := projectRecord(db.Thing{ID: "a", Title: "t", Status: db.StatusOpen, Body: "b"}, sel)
		require.NoError(t, err)
		assert.JSONEq(t, `{"id":"a","title":"t","status":"open"}`, marshal(t, out))
	})

	t.Run("edge", func(t *testing.T) {
		sel, err := resolveSelector("slim", edgeSets)
		require.NoError(t, err)
		out, err := projectRecord(db.Edge{SourceID: "a", TargetID: "b", Type: "blocks", CreatedAt: "2026-01-01"}, sel)
		require.NoError(t, err)
		assert.JSONEq(t, `{"source_id":"a","target_id":"b","type":"blocks"}`, marshal(t, out))
	})

	t.Run("comment", func(t *testing.T) {
		sel, err := resolveSelector("slim", commentSets)
		require.NoError(t, err)
		out, err := projectRecord(db.Comment{ID: "c", ThingID: "a", Body: "hi", CreatedAt: "2026-01-01"}, sel)
		require.NoError(t, err)
		assert.JSONEq(t, `{"id":"c","thing_id":"a","body":"hi"}`, marshal(t, out))
	})

	// Canonical ordering: id/title lead regardless of struct/JSON field order.
	t.Run("canonical order", func(t *testing.T) {
		sel, err := resolveSelector("all", listSets)
		require.NoError(t, err)
		out, err := projectRecord(db.Thing{ID: "a", Title: "t", Status: db.StatusOpen}, sel)
		require.NoError(t, err)
		b := marshal(t, out)
		assert.Regexp(t, `^\{"id":"a","title":"t","status":"open"`, b)
	})
}

func marshal(t *testing.T, v any) string {
	t.Helper()
	b, err := json.Marshal(v)
	require.NoError(t, err)
	return string(b)
}

// apply emits a heterogeneous stream, so resolveApplySelectors resolves --fields
// once up-front into a per-type selector: a named set expands differently per
// result type, an explicit list is the same selector for both (projecting a
// sibling-type field as a silent miss), and empty defaults each op to its result
// type's working view — matching the singular mutations.
func TestResolveApplySelectors(t *testing.T) {
	t.Run("empty defaults to the working view per result type", func(t *testing.T) {
		sels, err := resolveApplySelectors("")
		require.NoError(t, err)
		assert.Equal(t, []string{"id", "title", "status", "frontier", "claimed", "stale", "type", "subtype", "effects"}, paths(sels.thing))
		assert.Equal(t, []string{"source_id", "target_id", "type", "updated_at", "updated_by"}, paths(sels.edge))
	})

	t.Run("slim expands per result type", func(t *testing.T) {
		sels, err := resolveApplySelectors("slim")
		require.NoError(t, err)
		assert.Equal(t, []string{"id", "title", "status"}, paths(sels.thing))
		assert.Equal(t, []string{"source_id", "target_id", "type"}, paths(sels.edge))
	})

	t.Run("compact is retired and rejected up-front", func(t *testing.T) {
		_, err := resolveApplySelectors("compact")
		require.Error(t, err)
		assert.Contains(t, err.Error(), "unknown field: compact")
	})

	t.Run("explicit list is the same selector for both types", func(t *testing.T) {
		// title is a thing-only field, source_id an edge-only one: both validate
		// against the union, and each op silently misses the sibling's field.
		sels, err := resolveApplySelectors("title,source_id")
		require.NoError(t, err)
		assert.Equal(t, []string{"title", "source_id"}, paths(sels.thing))
		assert.Equal(t, paths(sels.thing), paths(sels.edge))
	})

	t.Run("a field in neither type is rejected up-front", func(t *testing.T) {
		_, err := resolveApplySelectors("bogus")
		require.Error(t, err)
		assert.Contains(t, err.Error(), "unknown field: bogus")
	})
}

// children is structural — the tree always recurses and attaches it. Naming it
// in --fields must error, otherwise an agent could pass it expecting to keep the
// subtree and instead get a silent no-op (and reach for it as the one selectable
// field, the trap that flattened trees before this was fixed).
func TestTreeRejectsChildrenField(t *testing.T) {
	sel, err := resolveSelector("id,children", treeSets)
	require.Error(t, err)
	assert.Contains(t, err.Error(), "unknown field: children")
	assert.Nil(t, sel.Paths)
}

// effects carries a thing mutation's secondary effects (cancel-cascade
// descendants, preserved boundaries). It's a mutation-result field, not a thing
// field: on by default for every thing mutation and every apply op, and
// selectable by an explicit --fields on the thing mutations (mutationSets) and
// apply — but rejected on the read commands (list, tree, ready, show), which
// reconstruct no mutation and so can emit none, and on link/unlink (edgeSets),
// which produce no effect at all now the addressed-evidence auto-close is gone
// (migration 036). Pinned so the field can't silently vanish from the mutation
// vocabulary and can't leak into the vocabularies that must not carry it.
func TestEffectsSelectorScope(t *testing.T) {
	t.Run("mutation accepts effects", func(t *testing.T) {
		sel, err := resolveSelector("id,effects", mutationSets)
		require.NoError(t, err)
		assert.Equal(t, []string{"id", "effects"}, paths(sel))
	})
	t.Run("edge rejects effects", func(t *testing.T) {
		_, err := resolveSelector("source_id,effects", edgeSets)
		require.Error(t, err, "an edge mutation produces no effects, so naming the field is an error")
		assert.Contains(t, err.Error(), "unknown field: effects")
	})
	t.Run("apply accepts effects", func(t *testing.T) {
		sels, err := resolveApplySelectors("id,effects")
		require.NoError(t, err)
		assert.Equal(t, []string{"id", "effects"}, paths(sels.thing))
	})

	// A read reconstructs no mutation, so `things <read> --fields effects` is an
	// unknown-field error, not a validated no-op that emits {} per row.
	for _, tc := range []struct {
		cmd  string
		sets projectionSets
	}{
		{"list", listSets},
		{"tree", treeSets},
		{"ready", readySets},
		{"show", showSets},
	} {
		t.Run(tc.cmd+" rejects effects", func(t *testing.T) {
			_, err := resolveSelector("id,effects", tc.sets)
			require.Error(t, err)
			assert.Contains(t, err.Error(), "unknown field: effects")
		})
	}

	// The three former splice tokens are gone: naming any of them now errors as an
	// unknown field on every mutation surface. Since --fields validation runs before
	// the write, a stray token aborts the whole mutation, so a regression here is
	// user-visible, not silent.
	for _, name := range []string{"cascaded_descendants", "preserved_boundary_descendants", "cascaded"} {
		t.Run("mutation rejects "+name, func(t *testing.T) {
			_, err := resolveSelector(name, mutationSets)
			require.Error(t, err)
			assert.Contains(t, err.Error(), "unknown field: "+name)
		})
		t.Run("edge rejects "+name, func(t *testing.T) {
			_, err := resolveSelector(name, edgeSets)
			require.Error(t, err)
			assert.Contains(t, err.Error(), "unknown field: "+name)
		})
		t.Run("apply rejects "+name, func(t *testing.T) {
			_, err := resolveApplySelectors(name)
			require.Error(t, err)
			assert.Contains(t, err.Error(), "unknown field: "+name)
		})
	}
}

// view.Subtree derives frontier onto every node, and the default working
// view carries it, so renderTree must show each node's own frontier —
// root and descendant alike. A blocked child proves the descendant keeps its own
// derived value (not the root's, and not stripped): the working-view default
// projects frontier onto every node.
func TestRenderTreeKeepsFrontierOnDescendants(t *testing.T) {
	root := &view.ForestNode{
		Thing: db.Thing{ID: "root", Title: "root", Frontier: db.FrontierReady},
		Children: []*view.ForestNode{
			{Thing: db.Thing{ID: "child", Title: "child", Frontier: db.FrontierBlocked}},
		},
	}

	sel, err := resolveSelector("", treeSets)
	require.NoError(t, err)

	node, err := renderTree(root, sel)
	require.NoError(t, err)

	assert.Equal(t, string(db.FrontierReady), node["frontier"], "root shows its own frontier")
	children, ok := node["children"].([]map[string]any)
	require.True(t, ok, "children is the rendered subtree")
	require.Len(t, children, 1)
	assert.Equal(t, string(db.FrontierBlocked), children[0]["frontier"], "a blocked descendant carries its own frontier")
}

// thingAllowed (this package's --fields selectable set) and the published
// output schema's thingProperties (internal/schema, exposed here via
// schema.ThingPropertyNames) both derive from db.Thing's fields via invopop
// reflection, so a new column surfaces in both from one edit. This test
// enumerates db.Thing's actual JSON tags with the standard reflect package —
// independent of either derivation — and asserts every one lands in both
// sets; it would catch a regression where thingAllowed or thingProperties
// silently fell back to a hand-maintained list that drifted from the struct.
func TestThingFieldsSurfaceInAllowedAndOutputSchema(t *testing.T) {
	schemaNames := map[string]bool{}
	for _, n := range schema.ThingPropertyNames() {
		schemaNames[n] = true
	}

	for f := range reflect.TypeFor[db.Thing]().Fields() {
		name, _, _ := strings.Cut(f.Tag.Get("json"), ",")
		if name == "" || name == "-" {
			continue
		}
		assert.True(t, thingAllowed.Top[name], "db.Thing field %q must be --fields selectable (thingAllowed)", name)
		assert.True(t, schemaNames[name], "db.Thing field %q must appear in the output schema (thingProperties)", name)
	}
}
