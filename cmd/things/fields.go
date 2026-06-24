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
		"priority":         true,
		"created_at":       true,
		"updated_at":       true,
		"created_by":       true,
		"updated_by":       true,
		"created_host":     true,
		"updated_host":     true,
		"created_session":  true,
		"updated_session":  true,
		// created_identity/updated_identity are derived (the actor@host · session
		// composite), not stored columns — projection-only, like effective_status.
		// They are intentionally outside thingColumns, so rejectColumnProperties
		// doesn't guard them; a write never touches them.
		"created_identity": true,
		"updated_identity": true,
		"scopes":           true,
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
	baseDefaults = []string{"id", "title", "status", "type", "subtype", "priority", "properties.area"}
	// list carries updated_identity by default: filtering to status=active is the
	// single-pane "what's in flight, by whom" query, and the claimant is the actor
	// who last touched the row (`actor@host · session`). Omitted when empty (legacy
	// rows, human-only writes with no actor).
	listDefaults  = fieldselect.Paths(slices.Concat(baseDefaults, []string{"effective_status", "updated_identity"})...)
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
	"outcome", "conditions", "priority",
	"scopes", "properties", "edges",
	"created_at", "updated_at",
	"created_by", "updated_by",
	"created_host", "updated_host",
	"created_session", "updated_session",
	"created_identity", "updated_identity",
	"unblocks", "children",
	"comments", "inherited_context", "siblings",
	// comment / inherited-context entry sub-fields (id/title/body/created_at
	// already ranked above). session here is the comment column; created_by is
	// ranked above with the thing twins.
	"session", "from_status", "to_status", "kind",
}

// canonicalOrder is the shared ordering bound to canonicalKeyOrder, built once.
var canonicalOrder = fieldselect.NewKeyOrder(canonicalKeyOrder)

// orderize binds the package-level canonicalOrder so call sites don't repeat it.
func orderize(v any) any {
	return canonicalOrder.Apply(v)
}
