package db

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
