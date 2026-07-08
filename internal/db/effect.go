package db

import "github.com/invopop/jsonschema"

// Effect is the uniform secondary-effect shape a mutation returns alongside its
// primary record: a flat list of {record, relation, reason}. The three former
// cascade arrays (cascaded_descendants, preserved_boundary_descendants,
// cascaded) all map onto this one list, distinguished by relation. reason is
// relation-dependent — present for resolved_evidence, omitted elsewhere.
type Effect struct {
	Record   any    `json:"record"`
	Relation string `json:"relation"`
	Reason   string `json:"reason,omitempty"`
}

// JSONSchemaExtend narrows Effect's reflected Record property to "some
// object": Record is typed any, which invopop reflects as a schema matching
// anything at all, including non-objects. Record varies structurally by
// relation — a ClosureDescendant for cascaded_descendant/preserved_boundary, a
// slim id/status ref for resolved_evidence (see resolvedEvidenceRef below) —
// so it's bounded to "an object" and no further, the same call the
// hand-written schema made before reflection replaced it.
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

// EdgeResult is an edge mutation's output (link/unlink) — ThingResult's edge
// counterpart, same embedding rationale.
type EdgeResult struct {
	Edge
	Effects []Effect `json:"effects,omitempty"`
}

// resolvedEvidenceRef is the record a resolved_evidence effect carries: the
// auto-closed evidence's id and status, no title. CascadedResolution's reason
// lifts to the Effect level. ClosureDescendant can't stand in as the record —
// its Title has no omitempty, so reusing it here would emit a "title":"" key on
// every resolved_evidence entry; this dedicated struct has no title field at all.
type resolvedEvidenceRef struct {
	ID     string `json:"id"`
	Status Status `json:"status"`
}

// EffectsFromClosure flattens an update/delete ClosureOutcome into the uniform
// effects list: cancel-cascade descendants, preserved boundaries, then
// addressed-evidence auto-closes, in that order.
func EffectsFromClosure(o ClosureOutcome) []Effect {
	var effects []Effect
	for _, d := range o.CascadedDescendants {
		effects = append(effects, Effect{Record: d, Relation: "cascaded_descendant"})
	}
	for _, d := range o.PreservedBoundaryDescendants {
		effects = append(effects, Effect{Record: d, Relation: "preserved_boundary"})
	}
	effects = append(effects, EffectsFromResolutions(o.Cascaded)...)
	return effects
}

// EffectsFromResolutions maps addressed-evidence auto-closes — link's return and
// the Cascaded slice inside a ClosureOutcome — onto effects. The reason lifts to
// the Effect level; the record carries just the closed evidence's id/status.
func EffectsFromResolutions(rs []CascadedResolution) []Effect {
	effects := make([]Effect, 0, len(rs))
	for _, r := range rs {
		effects = append(effects, Effect{
			Record:   resolvedEvidenceRef{ID: r.ID, Status: r.Status},
			Relation: "resolved_evidence",
			Reason:   r.Reason,
		})
	}
	return effects
}
