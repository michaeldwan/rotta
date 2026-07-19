package db

import "github.com/invopop/jsonschema"

// Effect is the uniform secondary-effect shape a mutation returns alongside its
// primary record: a flat list of {record, relation}. The two cascade arrays
// (cascaded_descendants, preserved_boundary_descendants) both map onto this one
// list, distinguished by relation.
type Effect struct {
	Record   any    `json:"record"`
	Relation string `json:"relation"`
}

// JSONSchemaExtend narrows Effect's reflected Record property to "some
// object": Record is typed any, which invopop reflects as a schema matching
// anything at all, including non-objects. Record is a ClosureDescendant for
// both of today's relations, but it stays typed any because the list is meant
// to carry structurally different records per relation — so it's bounded to
// "an object" and no further, the same call the hand-written schema made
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
// effects list: cancel-cascade descendants, then preserved boundaries.
func EffectsFromClosure(o ClosureOutcome) []Effect {
	var effects []Effect
	for _, d := range o.CascadedDescendants {
		effects = append(effects, Effect{Record: d, Relation: "cascaded_descendant"})
	}
	for _, d := range o.PreservedBoundaryDescendants {
		effects = append(effects, Effect{Record: d, Relation: "preserved_boundary"})
	}
	return effects
}
