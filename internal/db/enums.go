package db

// Exported accessors for the validation enums, so out-of-package consumers (the
// schema generator) source their value lists from the same declarations the
// validators use rather than re-typing them. Each returns a fresh copy so a
// caller can't mutate package state.

// ValidStatuses returns the canonical status enum in lifecycle order.
func ValidStatuses() []string { return statusStrings(validStatuses) }

// LiveStatuses returns the non-terminal status subset.
func LiveStatuses() []string { return statusStrings(liveStatuses) }

// StatusesRequiringOutcome returns the post-observed statuses gated on a
// non-empty outcome (the planned-gate, generalized).
func StatusesRequiringOutcome() []string { return statusStrings(statusesRequiringOutcome) }

// TerminalStatuses returns the statuses that require a message to land.
func TerminalStatuses() []string { return statusStrings(terminalStatuses) }

// ValidThingTypes returns the collapsed type enum in canonical order.
func ValidThingTypes() []string { return thingTypeStrings(validThingTypes) }

// ValidEdgeTypes returns the edge type enum in canonical order.
func ValidEdgeTypes() []string { return edgeTypeStrings(validEdgeTypes) }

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
	return append(derived, statusStrings(validStatuses)...)
}
