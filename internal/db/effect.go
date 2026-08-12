package db

import "github.com/invopop/jsonschema"

// Effect is the uniform secondary-effect shape a mutation returns alongside its
// primary record: a flat list of {record, relation}. Every ClosureOutcome array
// (reparented_notes, removed_parents, cascaded_descendants,
// preserved_boundary_descendants) maps onto this one list, distinguished by
// relation.
type Effect struct {
	Record   any    `json:"record"`
	Relation string `json:"relation"`
}

// JSONSchemaExtend narrows Effect's reflected Record property to "some
// object": Record is typed any, which invopop reflects as a schema matching
// anything at all, including non-objects. The list carries structurally
// different records per relation — a ClosureDescendant for the two cascade
// relations and removed_parent, a ReparentedNote (which adds the parents it
// removed) for reparented_note — which is why Record stays typed any, bounded
// to "an object" and no further: the same call the hand-written schema made
// before reflection replaced it.
func (Effect) JSONSchemaExtend(s *jsonschema.Schema) {
	s.Properties.Set("record", &jsonschema.Schema{Type: "object"})
}

// ThingResult is a thing mutation's output (new/update/delete): the thing
// plus its effects, embedded so Thing's fields promote to the top level — no
// top-level "record" wrapper key. cmd/things's emit path (wrapResult) and
// internal/web's status-write handler both marshal this directly — every
// emitted key is a field on this struct, never a post-marshal map splice. The
// published output schema (internal/schema's thingProperties/effectsField)
// reflects the same two component types, Thing and Effect, rather than this
// wrapper directly, so it stays the one schema every Thing-shaped output
// (mutations, and the read commands that share the shape) is built from.
type ThingResult struct {
	Thing
	Effects []Effect `json:"effects,omitempty"`
}

// EffectsFromClosure flattens an update/delete ClosureOutcome into the uniform
// effects list, in this function's own fixed emission order: reparented
// notes, then a reparent_to's removed parents, then cancel-cascade
// descendants, then preserved boundaries. That order is not a record of when
// the transaction computed each field — PreservedBoundaryDescendants is
// assigned during the pre-mutation closure analysis, before the row UPDATE,
// while CascadedDescendants is only populated afterward, in the post-update
// cancel-cascade loop — the reverse of the order emitted here.
func EffectsFromClosure(o ClosureOutcome) []Effect {
	var effects []Effect
	for _, n := range o.ReparentedNotes {
		effects = append(effects, Effect{Record: n, Relation: "reparented_note"})
	}
	for _, d := range o.RemovedParents {
		effects = append(effects, Effect{Record: d, Relation: "removed_parent"})
	}
	for _, d := range o.CascadedDescendants {
		effects = append(effects, Effect{Record: d, Relation: "cascaded_descendant"})
	}
	for _, d := range o.PreservedBoundaryDescendants {
		effects = append(effects, Effect{Record: d, Relation: "preserved_boundary"})
	}
	return effects
}
