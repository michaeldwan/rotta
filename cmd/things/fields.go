package main

import (
	"encoding/json"
	"fmt"
	"maps"
	"slices"
	"strings"

	"github.com/michaeldwan/things/internal/db"
	"github.com/michaeldwan/things/internal/fieldselect"
	"github.com/michaeldwan/things/internal/schema"
)

// thingAllowed's Top set is derived from schema.ThingPropertyNames — the
// invopop reflection of db.Thing that builds the read output schema's
// thingProperties(). It carries no "effects": a read command reconstructs no
// mutation, so it can emit none, and `things list --fields effects` is a
// deliberate unknown-field error. A new db.Thing field surfaces here and in the
// output schema from one edit, not two. Property and edge sub-keys are
// free-form, hence the Prefixes below, which reflection can't express.
var thingAllowed = fieldselect.AllowSet{
	Top:      topSet(schema.ThingPropertyNames()),
	Prefixes: []string{"properties.", "edges."},
}

// mutationThingAllowed is thingAllowed plus the mutation-result fields — its Top
// derives from schema.ThingResultPropertyNames (base thing fields + "effects"),
// so a mutation-result field surfaces here and in the mutation output schema
// from the one schema.go edit, mirroring thingAllowed's tie to
// ThingPropertyNames. It's the allowlist for new/update/delete and apply's thing
// ops, which return a db.ThingResult (a db.Thing plus its effects list), not a
// bare db.Thing.
var mutationThingAllowed = fieldselect.AllowSet{
	Top: topSet(schema.ThingResultPropertyNames()),
	// Same free-form sub-key prefixes as the read path — reuse the one list so a
	// new prefix can't land on reads but silently miss mutation --fields.
	Prefixes: thingAllowed.Prefixes,
}

// topSet builds a fieldselect.AllowSet.Top membership map from a name list.
func topSet(names []string) map[string]bool {
	m := make(map[string]bool, len(names))
	for _, n := range names {
		m[n] = true
	}
	return m
}

var (
	readyAllowed = thingAllowed.With("unblocks")
	// tree's --fields narrows per-node fields only; children is structural and
	// always rendered, so it's deliberately not a selectable field here.
	treeAllowed = thingAllowed

	// baseDefaults is the shared working view every list-shaped command starts
	// from — narrow columns you scan a batch by. Per-command defaults extend it
	// with their synthetic fields. frontier is in base and carried
	// uniformly, including on tree descendants (view.Subtree derives it onto
	// every node). claimed rides alongside it — a live claim (`things claim`)
	// doesn't change frontier, so without claimed in the default view a
	// claimed thing would look identical to an unclaimed one in a scanned
	// list; omitempty drops it when false, so it costs nothing on the common
	// unclaimed row. type is in base because a mixed list is unreadable without
	// it: an observation, a task, and a plan are scanned differently, and
	// telling them apart otherwise costs a second lookup per row. subtype stays
	// alongside it as the freeform reading aid it has always been.
	// properties.area is excluded so the default stays a static,
	// project-independent slice (group by a facet with an explicit --fields
	// ...,properties.area when wanted).
	baseDefaults = []string{"id", "title", "status", "frontier", "claimed", "type", "subtype", "priority"}
	// list carries updated_identity by default: it's the "who last touched this"
	// projection (`actor · session`) for scanning a list of live work. Note this
	// is the last writer, NOT the claimant — claiming writes only the claims table
	// and never bumps updated_by. Omitted when empty (legacy rows, human-only
	// writes with no actor).
	listDefaults  = fieldselect.Paths(slices.Concat(baseDefaults, []string{"updated_identity"})...)
	readyDefaults = fieldselect.Paths(slices.Concat(baseDefaults, []string{"unblocks"})...)
	treeDefaults  = fieldselect.Paths(baseDefaults...)

	// thingSlim is the smallest useful confirmation shape for a thing row — the
	// `slim` named set for every thing-emitting command.
	thingSlim = fieldselect.Paths("id", "title", "status")

	// Edge and comment field sets. These commands don't yet take --fields, but
	// the vocabulary is owned here so the downstream mutation/apply leaves consume
	// one definition rather than re-derive per command. Top mirrors the db.Edge /
	// db.Comment JSON tags; edges and comments carry no free-form sub-maps, so no
	// Prefixes.
	// No "effects": an edge mutation produces no secondary effect. The one that
	// could was link's addressed-evidence auto-close, gone with the rest of that
	// machinery (migration 036).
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
	// (id,title,status,frontier,subtype,priority) — a mutation confirms
	// the write with the scan shape, and the full row is the deliberate
	// `--fields all` ask, not the default dump. Validation is against
	// mutationThingAllowed (base thing fields + effects; a db.ThingResult has no
	// inherited_context/siblings/comments to project). slim is id,title,status.
	// The default carries effects so a cascade still surfaces under an omitted
	// --fields; a narrow explicit list can drop it. new/update/delete all share
	// this — effects is on for every thing mutation, so there is no cascade-only
	// variant.
	mutationSets = projectionSets{allowed: mutationThingAllowed, def: fieldselect.Paths(append(slices.Clone(baseDefaults), "effects")...), slim: thingSlim}

	edgeSets    = projectionSets{allowed: edgeAllowed, def: edgeDefault, slim: edgeSlim}
	commentSets = projectionSets{allowed: commentAllowed, def: commentDefault, slim: commentSlim}

	// applyAllowed is the union of the result types apply emits — a thing op
	// yields a db.ThingResult, an edge op a bare db.Edge. An explicit apply
	// --fields list validates against this union up-front, so a field valid for
	// either type passes; each op then projects against its own type, where a
	// field belonging to the sibling type is a silent miss (see
	// resolveApplySelectors). Built from mutationThingAllowed (base thing +
	// effects, carrying the properties./edges. prefixes) plus edge's top-level
	// names.
	applyAllowed = mutationThingAllowed.With(slices.Sorted(maps.Keys(edgeAllowed.Top))...)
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
// miss, not an error. A singular command emits one record type, so it fills
// only the matching field (new/update/delete → thing, link/unlink → edge) and
// leaves the other zero; emitOpResult reads the field the record's type selects,
// so the zero field is never projected.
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
// surrounding JSONL contract; returns true iff a line error was written.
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

// emitResult is the single emit path for a mutation and its secondary effects.
// It wraps the record and its effects into one struct (wrapResult), marshals
// that whole, projects through sel, and writes canonically ordered. effects is
// a real struct field, not a post-marshal map splice: an omitted --fields
// defaults to include it, so a cascade surfaces; a narrow explicit --fields can
// drop it. A no-effect mutation carries an empty (omitted) list and emits
// exactly like a plain projected record. rec is the engine's any-typed primary
// record (a db.Thing or db.Edge). Returns true iff a line error was written.
func emitResult(enc *json.Encoder, rec any, effects []db.Effect, sel fieldselect.Selector, raw []byte) bool {
	wrapped, err := wrapResult(rec, effects)
	if err != nil {
		return writeLineError(enc, err, raw)
	}
	m, err := fieldselect.ToMap(wrapped)
	if err != nil {
		return writeLineError(enc, err, raw)
	}
	_ = enc.Encode(orderize(sel.Project(m)))
	return false
}

// wrapResult joins a mutation's primary record and effects list into the value
// emitResult marshals: a db.ThingResult for a db.Thing record, the db.Edge
// itself for an edge. Thing is embedded in ThingResult, so its fields promote to
// the top level — there is no top-level "record" wrapper key, only the "effects"
// field alongside id/title/status/…. An edge needs no wrapper at all: only thing
// mutations produce effects, so there is nothing to join it to.
func wrapResult(rec any, effects []db.Effect) (any, error) {
	switch v := rec.(type) {
	case db.Thing:
		return db.ThingResult{Thing: v, Effects: effects}, nil
	case db.Edge:
		return v, nil
	default:
		return nil, fmt.Errorf("emitResult: unsupported record type %T", rec)
	}
}

// canonicalKeyOrder is the things-domain key list that fixes top-level output
// order (id/title first). The ordering mechanism lives in fieldselect so every
// transport orders identically.
var canonicalKeyOrder = []string{
	// Edge/comment identity columns rank right after id so projected edge and
	// comment rows lead with their subjects — source_id,target_id,type,… for
	// edges, id,thing_id,body,… for comments — instead of sinking these keys to
	// the tail (they're absent from the thing shape, so this never reorders things).
	"id", "thing_id", "source_id", "target_id", "goal_id",
	"title", "status", "frontier", "frontier_reasons", "claimed", "type", "subtype", "body",
	"goals", "priority",
	"scopes", "properties", "edges",
	// goal stamp-derivation fields (surfaced on a goal read via goals_current):
	// the verdict and its optional rationale.
	"verdict", "note",
	"created_at", "updated_at",
	"created_by", "updated_by",
	"created_session", "updated_session",
	"created_identity", "updated_identity",
	"unblocks", "children",
	"comments", "inherited_context", "siblings",
	// effects is the uniform secondary-effect list (cancel-cascade descendants,
	// preserved boundaries); record / relation are its per-entry sub-fields.
	"effects", "record", "relation",
	// comment / inherited-context entry sub-fields (id/title/body/created_at
	// already ranked above). session here is the comment/stamp column; created_by
	// is ranked above with the thing twins. reason is the comment and
	// effect-entry field. actor is stamp-only provenance.
	"session", "actor", "from_status", "to_status", "kind", "reason",
}

// canonicalOrder is the shared ordering bound to canonicalKeyOrder, built once.
var canonicalOrder = fieldselect.NewKeyOrder(canonicalKeyOrder)

// orderize binds the package-level canonicalOrder so call sites don't repeat it.
func orderize(v any) any {
	return canonicalOrder.Apply(v)
}
