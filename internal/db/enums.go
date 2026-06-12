package db

import "slices"

// Exported accessors for the validation enums, so out-of-package consumers (the
// schema generator) source their value lists from the same declarations the
// validators use rather than re-typing them. Each returns a fresh copy so a
// caller can't mutate package state.

// ValidStatuses returns the canonical status enum in lifecycle order.
func ValidStatuses() []string { return slices.Clone(validStatuses) }

// LiveStatuses returns the non-terminal status subset.
func LiveStatuses() []string { return slices.Clone(liveStatuses) }

// StatusesRequiringOutcome returns the post-observed statuses gated on a
// non-empty outcome (the planned-gate, generalized).
func StatusesRequiringOutcome() []string { return slices.Clone(statusesRequiringOutcome) }

// TerminalStatuses returns the statuses that require a message to land.
func TerminalStatuses() []string { return slices.Clone(terminalStatuses) }

// ValidThingTypes returns the collapsed type enum in canonical order.
func ValidThingTypes() []string { return slices.Clone(validThingTypes) }

// RecordTypes returns the type values that are records (never walk the
// progression): decision and commentary.
func RecordTypes() []string {
	return []string{ThingTypeDecision, ThingTypeCommentary}
}

// ValidEdgeTypes returns the edge type enum in canonical order.
func ValidEdgeTypes() []string { return slices.Clone(validEdgeTypes) }

// EffectiveStatuses returns the full set of values the derived effective_status
// field can take: the four derived names plus the raw statuses it mirrors
// otherwise.
func EffectiveStatuses() []string {
	derived := []string{
		EffectiveStatusReady,
		EffectiveStatusBlocked,
		EffectiveStatusDoneEligible,
		EffectiveStatusAddressed,
	}
	return append(derived, validStatuses...)
}
