package db

import "github.com/invopop/jsonschema"

// Exported accessors for the validation enums, so out-of-package consumers (the
// schema generator) source their value lists from the same declarations the
// validators use rather than re-typing them. Each returns a fresh copy so a
// caller can't mutate package state.
//
// Status, Type, and EdgeType additionally implement JSONSchema() so the
// reflected input schemas' enums are sourced from these same accessors — a new
// status, thing type, or edge type flows into the published schema with no
// second edit.

// ValidStatuses returns the canonical status enum in lifecycle order.
func ValidStatuses() []string { return enumStrings(validStatuses) }

// AllStatuses returns the canonical status enum as typed values.
func AllStatuses() []Status { return append([]Status(nil), validStatuses...) }

// LiveStatuses returns the non-terminal status subset.
func LiveStatuses() []string { return enumStrings(liveStatuses) }

// TerminalStatuses returns the statuses that require a message to land.
func TerminalStatuses() []string { return enumStrings(terminalStatuses) }

// ValidTypes returns the canonical thing-type enum, uncommitted first.
func ValidTypes() []string { return enumStrings(validTypes) }

// ValidEdgeTypes returns the edge type enum in canonical order.
func ValidEdgeTypes() []string { return enumStrings(validEdgeTypes) }

// Frontiers returns the full set of values the derived frontier
// field can take: the three derived names plus the raw statuses it mirrors
// otherwise. claimed is not among them — it's a separate signal (Thing.Claimed)
// that rides alongside whatever frontier value a thing reads.
func Frontiers() []string {
	derived := []string{
		string(FrontierReady),
		string(FrontierBlocked),
		string(FrontierReviewable),
	}
	return append(derived, enumStrings(validStatuses)...)
}

// FrontierReasonTypes returns the frontier_reasons vocabulary in the order a
// blocked thing's reasons sort. Exported so out-of-package couplings — notably
// the test pinning prime/header.md's enumeration to the shipped set — read the
// same declaration the derivation does.
func FrontierReasonTypes() []FrontierReasonType {
	return append([]FrontierReasonType(nil), frontierReasonTypes...)
}

// JSONSchema reflects Status as a string enum sourced from ValidStatuses.
func (Status) JSONSchema() *jsonschema.Schema {
	return &jsonschema.Schema{Type: "string", Enum: stringsToEnum(ValidStatuses())}
}

// JSONSchema reflects Type as a string enum sourced from ValidTypes.
func (Type) JSONSchema() *jsonschema.Schema {
	return &jsonschema.Schema{Type: "string", Enum: stringsToEnum(ValidTypes())}
}

// JSONSchema reflects EdgeType as a string enum sourced from ValidEdgeTypes.
func (EdgeType) JSONSchema() *jsonschema.Schema {
	return &jsonschema.Schema{Type: "string", Enum: stringsToEnum(ValidEdgeTypes())}
}

// JSONSchema reflects Frontier as a string enum sourced from
// Frontiers — the output-side counterpart to Status/EdgeType above,
// used when Thing (and anything embedding it) is reflected for an output schema.
func (Frontier) JSONSchema() *jsonschema.Schema {
	return &jsonschema.Schema{Type: "string", Enum: stringsToEnum(Frontiers())}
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
