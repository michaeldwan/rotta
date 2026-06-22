package main

import (
	"slices"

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
	listDefaults  = fieldselect.Paths(slices.Concat(baseDefaults, []string{"effective_status"})...)
	readyDefaults = fieldselect.Paths(slices.Concat(baseDefaults, []string{"effective_status", "unblocks"})...)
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

// canonicalKeyOrder is the things-domain key list that fixes top-level output
// order (id/title first). The ordering mechanism lives in fieldselect so every
// transport orders identically.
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

// canonicalOrder is the shared ordering bound to canonicalKeyOrder, built once.
var canonicalOrder = fieldselect.NewKeyOrder(canonicalKeyOrder)

// orderize binds the package-level canonicalOrder so call sites don't repeat it.
func orderize(v any) any {
	return canonicalOrder.Apply(v)
}
