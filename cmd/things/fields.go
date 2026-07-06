package main

import (
	"encoding/json"
	"maps"
	"slices"
	"strings"

	"github.com/michaeldwan/things/internal/db"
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

	// baseDefaults is the shared working view every list-shaped command starts
	// from — narrow columns you scan a batch by. Per-command defaults extend it
	// with their synthetic fields. effective_status is in base and carried
	// uniformly, including on tree descendants (view.Subtree derives it onto
	// every node). type is excluded — it's invariant `work` on every row, a dead
	// column in a scan; properties.area is excluded so the default stays a
	// static, project-independent slice (group by a facet with an explicit
	// --fields ...,properties.area when wanted).
	baseDefaults = []string{"id", "title", "status", "effective_status", "subtype", "priority"}
	// list carries updated_identity by default: filtering to status=active is the
	// single-pane "what's in flight, by whom" query, and the claimant is the actor
	// who last touched the row (`actor@host · session`). Omitted when empty (legacy
	// rows, human-only writes with no actor).
	listDefaults  = fieldselect.Paths(slices.Concat(baseDefaults, []string{"updated_identity"})...)
	readyDefaults = fieldselect.Paths(slices.Concat(baseDefaults, []string{"unblocks"})...)
	treeDefaults  = fieldselect.Paths(baseDefaults...)

	// thingSlim is the smallest useful confirmation shape for a thing row — the
	// `slim` named set for every thing-emitting command.
	thingSlim = fieldselect.Paths("id", "title", "status")

	// closureMeta names the two structural cancel-cascade metadata arrays that
	// emitClosureResult splices onto an update/delete/apply result (see emitSpliced).
	// They aren't thing fields, but those commands accept them as valid --fields
	// tokens so an explicit selector naming them passes rather than erroring as
	// unknown. Unlike tree's `children` (TestTreeRejectsChildrenField), naming them
	// is a harmless no-op: children had to be rejected because omitting it flattened
	// the subtree, but these splice unconditionally — naming or omitting them changes
	// nothing.
	closureMeta = []string{"cascaded_descendants", "preserved_boundary_descendants"}

	// evidenceMeta names the structural addressed-evidence auto-close array that
	// emitClosureResult (update/delete/apply) and emitEdgeCascade (link) splice on
	// when the mutation resolves an observation. Like closureMeta it's not a thing
	// field, but the same commands accept it as a --fields token so an explicit
	// selector naming it passes rather than erroring — and, because --fields
	// validation runs before the write, an unknown token would otherwise abort the
	// whole mutation, not just its projection.
	evidenceMeta = []string{"cascaded"}

	// Edge and comment field sets. These commands don't yet take --fields, but
	// the vocabulary is owned here so the downstream mutation/apply leaves consume
	// one definition rather than re-derive per command. Top mirrors the db.Edge /
	// db.Comment JSON tags; edges and comments carry no free-form sub-maps, so no
	// Prefixes.
	edgeAllowed = fieldselect.AllowSet{Top: map[string]bool{
		"source_id": true, "target_id": true, "type": true,
		"created_at": true, "updated_at": true,
		"created_by": true, "updated_by": true,
	}}
	edgeDefault = fieldselect.Paths("source_id", "target_id", "type", "updated_at", "updated_by")
	edgeSlim    = fieldselect.Paths("source_id", "target_id", "type")

	commentAllowed = fieldselect.AllowSet{Top: map[string]bool{
		"id": true, "thing_id": true, "title": true, "body": true,
		"created_at": true, "created_by": true, "session": true,
		"updated_at": true, "updated_by": true,
		"from_status": true, "to_status": true,
	}}
	commentDefault = fieldselect.Paths("id", "thing_id", "body", "created_at", "created_by", "session")
	commentSlim    = fieldselect.Paths("id", "thing_id", "body")
)

// projectionSets bundles the field-set vocabulary for one command's result type:
// the AllowSet an explicit list validates against, the default applied when
// --fields is empty, and the named `slim` expansion. `all` (via fieldselect.Parse)
// and `slim` are the only named sets; anything else is an explicit dotted list.
// resolveSelector reads these; commands never expand named sets themselves.
type projectionSets struct {
	allowed fieldselect.AllowSet
	def     fieldselect.Selector
	slim    fieldselect.Selector
}

var (
	listSets  = projectionSets{allowed: thingAllowed, def: listDefaults, slim: thingSlim}
	readySets = projectionSets{allowed: readyAllowed, def: readyDefaults, slim: thingSlim}
	treeSets  = projectionSets{allowed: treeAllowed, def: treeDefaults, slim: thingSlim}
	showSets  = projectionSets{allowed: showAllowed, def: fieldselect.Selector{All: true}, slim: thingSlim}

	// mutationSets is the vocabulary for the thing-returning mutations (new,
	// update, delete). An omitted --fields yields the working view
	// (id,title,status,effective_status,subtype,priority) — a mutation confirms
	// the write with the scan shape, and the full row is the deliberate
	// `--fields all` ask, not the default dump. Validation is against thingAllowed
	// (a bare db.Thing has no inherited_context/siblings/comments to project).
	// slim is id,title,status.
	mutationSets = projectionSets{allowed: thingAllowed, def: fieldselect.Paths(baseDefaults...), slim: thingSlim}

	// closureSets is mutationSets for update and delete — the mutations that can
	// close a parent and splice the cancel-cascade metadata, so they also accept
	// closureMeta as --fields tokens. new can't cascade, so it keeps mutationSets
	// and still rejects those tokens.
	closureSets = projectionSets{allowed: thingAllowed.With(closureMeta...).With(evidenceMeta...), def: mutationSets.def, slim: mutationSets.slim}

	// edgeSets is link's vocabulary; link can splice the addressed-evidence auto-close
	// array (emitEdgeCascade), so it accepts evidenceMeta as a --fields token too.
	edgeSets    = projectionSets{allowed: edgeAllowed.With(evidenceMeta...), def: edgeDefault, slim: edgeSlim}
	commentSets = projectionSets{allowed: commentAllowed, def: commentDefault, slim: commentSlim}

	// applyAllowed is the union of the result types apply emits — a thing op
	// yields a db.Thing, an edge op a db.Edge. An explicit apply --fields list
	// validates against this union up-front, so a field valid for either type
	// passes; each op then projects against its own type, where a field belonging
	// to the sibling type is a silent miss (see resolveApplySelectors). Built from
	// thingAllowed (which carries the properties./edges. prefixes) plus edge's
	// top-level names, and closureMeta so an explicit apply --fields naming the
	// cancel-cascade metadata validates identically to the standalone commands.
	applyAllowed = thingAllowed.With(slices.Sorted(maps.Keys(edgeAllowed.Top))...).With(closureMeta...).With(evidenceMeta...)
)

// resolveSelector turns a --fields flag value into the Selector to project with.
// Empty input yields the command's default. `all` and `slim` are the recognized
// named field-sets: `all` skips projection (via fieldselect.Parse), `slim`
// expands to this command's smallest confirmation shape. Anything else is an
// explicit comma-separated dotted list, validated against the AllowSet. A named
// set is only recognized as the entire flag value; it does not compose with
// explicit paths (e.g. `slim,title` is parsed as a literal path list, where
// `slim` fails validation as an unknown field).
func resolveSelector(flagValue string, sets projectionSets) (fieldselect.Selector, error) {
	switch strings.TrimSpace(flagValue) {
	case "":
		return sets.def, nil
	case "slim":
		return sets.slim, nil
	}
	sel, err := fieldselect.Parse(flagValue)
	if err != nil {
		return fieldselect.Selector{}, err
	}
	if err := sel.Validate(sets.allowed); err != nil {
		return fieldselect.Selector{}, err
	}
	return sel, nil
}

// applySelectors is an apply --fields value resolved into the selector to use per
// result type. `apply` emits a heterogeneous stream, and a named set expands
// differently per type (slim thing fields vs slim edge fields), so thing and edge
// carry their own selectors; an explicit dotted list is the same parsed selector
// for both, projected as-is so a field belonging to the sibling type is a silent
// miss, not an error.
type applySelectors struct {
	thing fieldselect.Selector
	edge  fieldselect.Selector
}

// resolveApplySelectors resolves an apply --fields value once, up-front — before
// any op commits — so an unknown field aborts the whole batch and apply stays
// atomic, rather than surfacing per-line after the transaction already wrote. An
// explicit list validates against applyAllowed, the union of every result type's
// fields; a named set expands per type. An omitted --fields defaults each op to
// its result type's working view — thing ops to the same shape the singular
// new/update/delete return (mutationSets.def), edge ops to the trimmed edge
// default (edgeSets.def) — so the batch surface echoes the same mutation-output
// contract as the singular commands. `--fields all` restores the full row.
func resolveApplySelectors(flagValue string) (applySelectors, error) {
	switch strings.TrimSpace(flagValue) {
	case "":
		return applySelectors{thing: mutationSets.def, edge: edgeSets.def}, nil
	case "slim":
		return applySelectors{thing: mutationSets.slim, edge: edgeSets.slim}, nil
	}
	sel, err := fieldselect.Parse(flagValue)
	if err != nil {
		return applySelectors{}, err
	}
	if err := sel.Validate(applyAllowed); err != nil {
		return applySelectors{}, err
	}
	return applySelectors{thing: sel, edge: sel}, nil
}

// record is the union of row types a record-output command emits. projectRecord
// shapes any of them; the constraint keeps that entry point honest. db.Thing,
// db.Edge, and db.Comment are the three the downstream mutation/apply leaves
// pass; db.ReadyCandidate is a Thing plus its `unblocks` count, so ready routes
// through the same helper.
type record interface {
	db.Thing | db.Edge | db.Comment | db.ReadyCandidate
}

// projectRecord shapes one db.Thing, db.Edge, or db.Comment through sel and
// returns it canonically ordered, ready to hand to a json.Encoder. It is the
// single projection entry point every record-output command routes through — the
// read commands here and the downstream mutation/apply leaves — so ToMap +
// Project + orderize live in exactly one place instead of being re-derived per
// command.
func projectRecord[T record](v T, sel fieldselect.Selector) (any, error) {
	m, err := fieldselect.ToMap(v)
	if err != nil {
		return nil, err
	}
	return orderize(sel.Project(m)), nil
}

// emitProjected writes one record always projected through sel — no
// native-order shortcut. Every thing/edge/comment mutation (new, update,
// delete, link, unlink, comment) defaults to a narrow projection (mutationSets/
// edgeSets/commentSets carry a trimmed `def`, not the full row), so an omitted
// --fields still shapes the output; every line goes through projectRecord,
// including `all`, which re-shapes to canonical order like the read commands.
// A projection failure streams as a per-line error envelope, matching the
// surrounding NDJSON contract; returns true iff a line error was written.
// Selector validity is enforced command-level before any writes via
// resolveSelector, so the error path here is effectively a marshalling backstop.
func emitProjected[T record](enc *json.Encoder, v T, sel fieldselect.Selector, raw []byte) bool {
	out, err := projectRecord(v, sel)
	if err != nil {
		return writeLineError(enc, err, raw)
	}
	_ = enc.Encode(out)
	return false
}

// emitSpliced projects v through sel, splices the given structural fields into
// the projected map, and writes it canonically ordered. The extra fields are
// operation metadata a cascade produces (cascaded_descendants, cascaded, …) that
// must ride the output regardless of --fields, so it can't route through
// emitProjected: the keys have to land in the map before orderize runs
// (canonicalKeyOrder is the only ordering hook), and emitProjected doesn't expose
// that unordered map. Callers pass only non-empty arrays, so a no-cascade op emits
// exactly like the plain projected record. Returns true iff a line error was written.
func emitSpliced[T record](enc *json.Encoder, v T, sel fieldselect.Selector, raw []byte, extra map[string]any) bool {
	m, err := fieldselect.ToMap(v)
	if err != nil {
		return writeLineError(enc, err, raw)
	}
	proj := sel.Project(m)
	maps.Copy(proj, extra)
	_ = enc.Encode(orderize(proj))
	return false
}

// emitClosureResult writes an update/apply thing result, injecting an update's
// cascade metadata (the child_of cancel cascade's canceled/preserved descendants,
// the addressed-evidence auto-close's resolved evidence) as structural fields when
// non-empty. A non-cascading update carries none and emits like the plain
// projected thing. Returns true iff a line error was written.
func emitClosureResult(enc *json.Encoder, thing db.Thing, outcome db.ClosureOutcome, sel fieldselect.Selector, raw []byte) bool {
	extra := map[string]any{}
	if len(outcome.CascadedDescendants) > 0 {
		extra["cascaded_descendants"] = outcome.CascadedDescendants
	}
	if len(outcome.PreservedBoundaryDescendants) > 0 {
		extra["preserved_boundary_descendants"] = outcome.PreservedBoundaryDescendants
	}
	if len(outcome.Cascaded) > 0 {
		extra["cascaded"] = outcome.Cascaded
	}
	return emitSpliced(enc, thing, sel, raw, extra)
}

// emitEdgeCascade writes a link result, splicing the addressed-evidence cascade
// array (the evidence auto-closed because the new addresses edge completed its
// closure) as a structural `cascaded` field when non-empty.
func emitEdgeCascade(enc *json.Encoder, edge db.Edge, cascaded []db.CascadedResolution, sel fieldselect.Selector, raw []byte) bool {
	var extra map[string]any
	if len(cascaded) > 0 {
		extra = map[string]any{"cascaded": cascaded}
	}
	return emitSpliced(enc, edge, sel, raw, extra)
}

// canonicalKeyOrder is the things-domain key list that fixes top-level output
// order (id/title first). The ordering mechanism lives in fieldselect so every
// transport orders identically.
var canonicalKeyOrder = []string{
	// Edge/comment identity columns rank right after id so projected edge and
	// comment rows lead with their subjects — source_id,target_id,type,… for
	// edges, id,thing_id,body,… for comments — instead of sinking these keys to
	// the tail (they're absent from the thing shape, so this never reorders things).
	"id", "thing_id", "source_id", "target_id",
	"title", "status", "effective_status", "type", "subtype", "body",
	"outcome", "conditions", "priority",
	"scopes", "properties", "edges",
	"created_at", "updated_at",
	"created_by", "updated_by",
	"created_host", "updated_host",
	"created_session", "updated_session",
	"created_identity", "updated_identity",
	"unblocks", "children",
	"comments", "inherited_context", "siblings",
	// cancel-cascade operation metadata: structural arrays a canceled update/apply
	// op appends alongside the projected root when non-empty (see emitClosureResult).
	"cascaded_descendants", "preserved_boundary_descendants",
	// addressed-evidence auto-close metadata: a structural array update/link/apply
	// appends when landing an addresser done closed the evidence it addresses.
	"cascaded",
	// comment / inherited-context entry sub-fields (id/title/body/created_at
	// already ranked above). session here is the comment column; created_by is
	// ranked above with the thing twins. reason is the cascaded-entry field.
	"session", "from_status", "to_status", "kind", "reason",
}

// canonicalOrder is the shared ordering bound to canonicalKeyOrder, built once.
var canonicalOrder = fieldselect.NewKeyOrder(canonicalKeyOrder)

// orderize binds the package-level canonicalOrder so call sites don't repeat it.
func orderize(v any) any {
	return canonicalOrder.Apply(v)
}
