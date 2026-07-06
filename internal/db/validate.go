package db

import (
	"encoding/json"
	"fmt"
	"slices"
	"strings"
	"unicode"

	"github.com/michaeldwan/things/internal/project"
)

// Status enum. Declaration order is canonical: it's the order rendered in
// validation error messages and the natural lifecycle progression
// (observed → planned → active → submitted → done, with canceled as an exit).
//
//	observed  — noticed, no commitment. Evidence lives here forever (it never
//	            declares an outcome, so it can never advance).
//	planned   — outcome declared. The observed → planned transition is the
//	            planning step, at any size.
//	active    — claimed, in flight.
//	submitted — doer claims complete against the stated outcome; awaiting
//	            confirmation.
//	done      — confirmer accepts. Terminal, requires a message.
//	canceled  — closed without landing. Terminal, requires a message.
var validStatuses = []Status{StatusObserved, StatusPlanned, StatusActive, StatusSubmitted, StatusDone, StatusCanceled}

var validStatusesMsg = oxfordOr(enumStrings(validStatuses))

// liveStatuses is the non-terminal subset — work still in flight. It's the
// default filter for `list` (the closest analog to the old open-only default,
// ported to the new enum).
var liveStatuses = []Status{StatusObserved, StatusPlanned, StatusActive, StatusSubmitted}

// statusesRequiringDeclaration are the post-`observed` states. A thing may not
// enter any of them without BOTH a non-empty outcome and non-empty conditions:
// the outcome states the goal, the conditions state how it's verified — together
// they're the declaration that separates committed work from a bare noticing.
// Generalized to every advanced status so an agent can't slip an undeclared row
// into `ready` by jumping observed → active directly. Recorded as a design call
// on the status-progression ticket (gate scope: planned + active + submitted,
// not planned-only).
var statusesRequiringDeclaration = []Status{StatusPlanned, StatusActive, StatusSubmitted}

func requiresDeclaration(status Status) bool {
	return slices.Contains(statusesRequiringDeclaration, status)
}

// validateDeclarationGate enforces "outcome and conditions required to advance
// past observed": a thing may not rest in a post-observed status without both a
// non-empty outcome and non-empty conditions. The error names whichever
// field(s) are missing (outcome, conditions, or both). Shared by the create and
// update paths so the gate can't drift between them — the same reason
// validateTerminalMessage is a shared helper. Whitespace-only values count as
// empty.
func validateDeclarationGate(status Status, outcome, conditions string) error {
	if !requiresDeclaration(status) {
		return nil
	}
	var missing []string
	if strings.TrimSpace(outcome) == "" {
		missing = append(missing, "outcome")
	}
	if strings.TrimSpace(conditions) == "" {
		missing = append(missing, "conditions")
	}
	if len(missing) == 0 {
		return nil
	}
	return &ValidationError{
		Field:   strings.Join(missing, ","),
		Message: fmt.Sprintf("required to enter status %q", status),
	}
}

// terminalStatuses require a message on the operation landing the thing
// there. done means landed; canceled means closed without landing. Both
// are provenance-critical transitions.
var terminalStatuses = []Status{StatusDone, StatusCanceled}

// isTerminalStatus reports whether a status is closed (done or canceled).
func isTerminalStatus(s Status) bool { return slices.Contains(terminalStatuses, s) }

// validateTerminalMessage enforces "message required when a thing is being
// landed at a terminal value." Every thing is now work; a terminal landing
// (done/canceled) must carry a message. Called from CreateThing (status always
// present) and from UpdateThing only when p.Status is explicitly supplied — so
// a title-fix on an already-done thing does not need a fresh message.
// Whitespace-only messages count as empty.
func validateTerminalMessage(status Status, message string) error {
	if !isTerminalStatus(status) {
		return nil
	}
	if strings.TrimSpace(message) != "" {
		return nil
	}
	return &ValidationError{
		Field:   "message",
		Message: fmt.Sprintf("required for terminal status %q", status),
	}
}

// validateCascade enforces that the transient cascade option is valid only for a
// transition to canceled. cascade cancels a target's eligible open descendants;
// done is a strict completion gate with no cascade escape, and a non-terminal
// update has nothing to cascade. A false cascade is always fine.
func validateCascade(cascade bool, status *Status) error {
	if !cascade {
		return nil
	}
	if status == nil || *status != StatusCanceled {
		return &ValidationError{
			Field:   "cascade",
			Message: "valid only for a transition to canceled",
		}
	}
	return nil
}

func validateStatus(s Status) error {
	if !slices.Contains(validStatuses, s) {
		return &ValidationError{
			Field:   "status",
			Message: fmt.Sprintf("invalid value %q (must be %s)", s, validStatusesMsg),
		}
	}
	return nil
}

// Thing type enum — collapsed to a single value. A comment is no longer a
// things row (it lives in the standalone comments table), so `work` is the only
// type a things row can carry. The column is kept (frozen to this constant)
// rather than dropped, to avoid a things-table rebuild + wire/codec churn
// entangled with the separate sync-decoupling work (01ks0cyvg); fully dropping
// it is a fast-follow gated on that.
var validThingTypes = []ThingType{ThingTypeWork}

// validThingTypesMsg renders the enum for error messages with an Oxford "or".
var validThingTypesMsg = oxfordOr(enumStrings(validThingTypes))

// legacyTypeMigration maps pre-collapse type values to their migration hint.
// They're rejected with the hint rather than the generic "invalid value"
// message so an agent (or a stale skill) hitting the old vocabulary learns
// where it went.
var legacyTypeMigration = map[string]string{
	"issue": "work (subtype \"issue\")",
	"plan":  "work (subtype \"plan\")",
	"task":  "work",
	"note":  "work (subtype \"question\") or a comment",
}

func validateType(s ThingType) error {
	if slices.Contains(validThingTypes, s) {
		return nil
	}
	if s == "comment" {
		return &ValidationError{
			Field:   "type",
			Message: fmt.Sprintf("comment is no longer a thing type; use `things comment` to capture a note (must be %s)", validThingTypesMsg),
		}
	}
	if hint, ok := legacyTypeMigration[string(s)]; ok {
		return &ValidationError{
			Field:   "type",
			Message: fmt.Sprintf("type %q was removed in the type collapse; use %s (valid types: %s)", s, hint, validThingTypesMsg),
		}
	}
	return &ValidationError{
		Field:   "type",
		Message: fmt.Sprintf("invalid value %q (must be %s)", s, validThingTypesMsg),
	}
}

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
	// Single-line label like title: reject control chars so a synced subtype
	// can't carry escapes into a future facet column.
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

// propertyKeyAliases maps a deprecated properties key to the top-level field it
// should be supplied as. Rejected like column-name keys, but with a redirect to
// the current field. ReservedPropertyKeys and the input schema both source from
// this, so adding an alias is one edit.
// 'scope' (singular) is the former properties key; scope now lives on the
// things.scopes column, supplied via the top-level scopes field. The
// column-derived reserved set only covers 'scopes' (plural), so without this
// alias a caller passing properties.scope would write an inert property nothing
// reads — redirect it to a loud error instead.
var propertyKeyAliases = map[string]string{"kind": "subtype", "scope": "scopes"}

// columnKeySet is the set of things column names (ColumnKeys, derived from
// thingColumns). A properties-bag key matching a column would silently shadow
// it, so rejectColumnProperties refuses it.
var columnKeySet = func() map[string]bool {
	set := make(map[string]bool, len(ColumnKeys()))
	for _, c := range ColumnKeys() {
		set[c] = true
	}
	return set
}()

// ReservedPropertyKeys returns every key forbidden inside the properties bag:
// the column names (a bag key matching one would silently shadow the column)
// plus the deprecated aliases. rejectColumnProperties enforces this at write
// time; the input schema marks the same keys as not-allowed.
func ReservedPropertyKeys() []string {
	keys := ColumnKeys()
	for alias := range propertyKeyAliases {
		keys = append(keys, alias)
	}
	return keys
}

// rejectColumnProperties refuses properties-bag keys that name a real column.
// The bag is free-form, so a key like "priority" or "status" would otherwise
// land a row the column-aware reads ignore — a value the writer believes they
// set but nothing reads. The set is derived from the columns themselves, not a
// hand-maintained list, so it covers every column uniformly and can't drift. A
// deprecated alias (e.g. "kind") gets a redirect to the field that replaced it.
func rejectColumnProperties(props map[string]json.RawMessage) error {
	for k := range props {
		switch {
		case propertyKeyAliases[k] != "":
			return &ValidationError{
				Field:   "properties." + k,
				Message: k + " is the former name of " + propertyKeyAliases[k] + "; supply it as the top-level " + propertyKeyAliases[k] + " field",
			}
		case columnKeySet[k]:
			return &ValidationError{
				Field:   "properties." + k,
				Message: k + " is a column, not a property; supply it as a top-level field",
			}
		}
	}
	return nil
}

// validatePriority enforces the priority bound: a supplied value must be one of
// {-1, 0, 1} (1 = more important, 0 = normal, -1 = less). nil means "not
// supplied" — the column keeps its DEFAULT 0 on create, or is left unchanged on
// update.
func validatePriority(p *int) error {
	if p == nil {
		return nil
	}
	switch *p {
	case -1, 0, 1:
		return nil
	}
	return &ValidationError{
		Field:   "priority",
		Message: fmt.Sprintf("invalid value %d (must be -1, 0, or 1)", *p),
	}
}

func oxfordOr(items []string) string {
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
