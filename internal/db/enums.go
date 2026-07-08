package db

import "github.com/invopop/jsonschema"

// Exported accessors for the validation enums, so out-of-package consumers (the
// schema generator) source their value lists from the same declarations the
// validators use rather than re-typing them. Each returns a fresh copy so a
// caller can't mutate package state.
//
// Status, ThingType, and EdgeType additionally implement JSONSchema() so the
// reflected input schemas' enums are sourced from these same accessors — a new
// status or edge type flows into the published schema with no second edit.

// ValidStatuses returns the canonical status enum in lifecycle order.
func ValidStatuses() []string { return enumStrings(validStatuses) }

// AllStatuses returns the canonical status enum as typed values.
func AllStatuses() []Status { return append([]Status(nil), validStatuses...) }

// LiveStatuses returns the non-terminal status subset.
func LiveStatuses() []string { return enumStrings(liveStatuses) }

// StatusesRequiringDeclaration returns the post-observed statuses gated on a
// non-empty outcome and conditions (the planned-gate, generalized).
func StatusesRequiringDeclaration() []string { return enumStrings(statusesRequiringDeclaration) }

// TerminalStatuses returns the statuses that require a message to land.
func TerminalStatuses() []string { return enumStrings(terminalStatuses) }

// ValidThingTypes returns the collapsed type enum in canonical order.
func ValidThingTypes() []string { return enumStrings(validThingTypes) }

// ValidEdgeTypes returns the edge type enum in canonical order.
func ValidEdgeTypes() []string { return enumStrings(validEdgeTypes) }

// EffectiveStatuses returns the full set of values the derived effective_status
// field can take: the four derived names plus the raw statuses it mirrors
// otherwise.
func EffectiveStatuses() []string {
	derived := []string{
		string(EffectiveStatusReady),
		string(EffectiveStatusBlocked),
		string(EffectiveStatusDoneEligible),
		string(EffectiveStatusAddressed),
	}
	return append(derived, enumStrings(validStatuses)...)
}

// JSONSchema reflects Status as a string enum sourced from ValidStatuses.
func (Status) JSONSchema() *jsonschema.Schema {
	return &jsonschema.Schema{Type: "string", Enum: stringsToEnum(ValidStatuses())}
}

// JSONSchema reflects ThingType as a string enum sourced from ValidThingTypes.
func (ThingType) JSONSchema() *jsonschema.Schema {
	return &jsonschema.Schema{Type: "string", Enum: stringsToEnum(ValidThingTypes())}
}

// JSONSchema reflects EdgeType as a string enum sourced from ValidEdgeTypes.
func (EdgeType) JSONSchema() *jsonschema.Schema {
	return &jsonschema.Schema{Type: "string", Enum: stringsToEnum(ValidEdgeTypes())}
}

// JSONSchema reflects EffectiveStatus as a string enum sourced from
// EffectiveStatuses — the output-side counterpart to Status/ThingType/
// EdgeType above, used when Thing (and anything embedding it) is reflected
// for an output schema.
func (EffectiveStatus) JSONSchema() *jsonschema.Schema {
	return &jsonschema.Schema{Type: "string", Enum: stringsToEnum(EffectiveStatuses())}
}

// stringsToEnum converts a []string enum value list to the []any Schema.Enum
// expects.
func stringsToEnum(vals []string) []any {
	out := make([]any, len(vals))
	for i, v := range vals {
		out[i] = v
	}
	return out
}
