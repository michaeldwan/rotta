package db

import (
	"fmt"
	"slices"
	"strings"
	"unicode"

	"github.com/michaeldwan/things/internal/project"
)

// Status enum. Declaration order is canonical: it's the order rendered in
// validation error messages. The authored vocabulary is a disposition set —
// there is no authored planning state: planning progress derives from the
// authored type and the goal state (things_frontier keys its actionable branch
// on type IN ('task','plan'), migration 040), and "someone is working this" is
// the runtime `claimed` signal
// (Thing.Claimed), derived from a claim record (migration 030) and exposed
// alongside — not inside — the derived frontier (migration 032).
//
//	open      — the one live status: noticed, and any work in flight. Goals and
//	            their stamps carry the planning/working progression.
//	done      — confirmer accepts. Terminal, requires a message.
//	canceled  — closed without landing. Terminal, requires a message.
var validStatuses = []Status{StatusOpen, StatusDone, StatusCanceled}

// liveStatuses is the non-terminal subset — work still in flight. It's the
// default filter for `list` (the closest analog to the old open-only default,
// ported to the new enum).
var liveStatuses = []Status{StatusOpen}

// terminalStatuses require a message on the operation landing the thing
// there. done means landed; canceled means closed without landing. Both
// are provenance-critical transitions.
var terminalStatuses = []Status{StatusDone, StatusCanceled}

// isTerminalStatus reports whether a status is closed (done or canceled).
func isTerminalStatus(s Status) bool { return slices.Contains(terminalStatuses, s) }

// validateEnum is the one membership check behind status, type, and frontier.
// valid is the canonical value list in declaration order, so the rejection
// message renders the vocabulary the way the enum declares it. OxfordOr runs
// only on the failure path.
func validateEnum[T ~string](field string, v T, valid []string) error {
	if slices.Contains(valid, string(v)) {
		return nil
	}
	return &ValidationError{
		Field:   field,
		Message: fmt.Sprintf("invalid value %q (must be %s)", v, OxfordOr(valid)),
	}
}

func validateStatus(s Status) error { return validateEnum("status", s, ValidStatuses()) }

// Type enum. Declaration order is canonical: it's the order rendered in
// validation error messages, and it runs uncommitted → committed. See the Type
// doc comment for what each value means.
var validTypes = []Type{TypeObservation, TypeTask, TypePlan}

func validateType(t Type) error { return validateEnum("type", t, ValidTypes()) }

// validateFrontier sources its vocabulary from Frontiers() — the three derived
// names plus the raw statuses the view mirrors — so it can't drift from the enum.
func validateFrontier(f Frontier) error { return validateEnum("frontier", f, Frontiers()) }

// validateSubtype enforces the subtype rule: subtype is a free-form reading aid
// (issue, plan, bug, idea, milestone, question, …) carried by a work thing. It
// has zero system behavior, so there's no allowlist — any non-blank string is
// accepted; an explicit all-whitespace value is rejected.
func validateSubtype(subtype string) error {
	if subtype == "" {
		return nil
	}
	if strings.TrimSpace(subtype) == "" {
		return &ValidationError{
			Field:   "subtype",
			Message: "must not be blank",
		}
	}
	// Single-line label like title: reject control characters before they reach
	// a rendered value.
	return rejectControlChars("subtype", subtype)
}

// normalizeScopes canonicalizes a caller-supplied scopes set for the
// things.scopes column. Each value is run through project.Classify unless it is
// already a typed kind:value id (project.ParseID), so a bare value gets its kind
// assigned once — leading '/' → path, contains '/' → git, else project — and an
// already-typed id is kept verbatim. Blank values are rejected; a nil/empty set
// is the legitimate "no caller scope" case (stampProvenanceScope fills the
// resolved project before create), so it returns an empty slice, not an error.
// No provenance fallback and no properties read live here.
func normalizeScopes(scopes []string) ([]string, error) {
	if len(scopes) == 0 {
		return []string{}, nil
	}
	out := make([]string, 0, len(scopes))
	for _, v := range scopes {
		if strings.TrimSpace(v) == "" {
			return nil, &ValidationError{
				Field:   "scopes",
				Message: "must not contain a blank value",
			}
		}
		if s, ok := project.ParseID(v); ok {
			out = append(out, s.ID())
			continue
		}
		out = append(out, project.Classify(v).ID())
	}
	return out, nil
}

// ReservedPropertyKeys returns every key forbidden inside the properties bag:
// the column names. A bag key matching one would silently shadow the column.
// Reserved-property-key rejection and the priority-range check that once lived
// alongside this (rejectColumnProperties, validatePriority) are schema-first
// for the write path now (internal/schema.Validate, run by the applier before a
// create/update reaches this package) — this function stays as the schema's key
// source (constrainPropertiesBag in internal/db/schema_extend.go).
func ReservedPropertyKeys() []string { return append(ColumnKeys(), "tags") }

// OxfordOr joins items with commas and a trailing "or", e.g. "a, b, or c".
func OxfordOr(items []string) string {
	switch len(items) {
	case 0:
		return ""
	case 1:
		return items[0]
	case 2:
		return items[0] + " or " + items[1]
	}
	return strings.Join(items[:len(items)-1], ", ") + ", or " + items[len(items)-1]
}

// rejectControlChars rejects single-line display fields carrying control
// characters (C0: U+0000–U+001F, DEL: U+007F, C1: U+0080–U+009F). These cause
// rendering and parsing problems for agents and terminals, and unlike multi-line
// body text these fields have no legitimate use for tabs or newlines.
func rejectControlChars(field, s string) error {
	for _, r := range s {
		if unicode.IsControl(r) {
			return &ValidationError{
				Field:   field,
				Message: fmt.Sprintf("contains control character U+%04X", r),
			}
		}
	}
	return nil
}

// validateTitle rejects titles containing control characters. Titles are
// single-line display text.
func validateTitle(title string) error {
	return rejectControlChars("title", title)
}
