package db

import (
	"encoding/json"
	"fmt"
	"maps"
	"slices"
	"strings"
	"time"
	"unicode"

	"zombiezen.com/go/sqlite"

	"github.com/michaeldwan/things/internal/id"
	"github.com/michaeldwan/things/internal/provenance"
)

// Thing is a task, note, or other trackable item.
//
// EffectiveStatus is a derived field exposing runtime reality without
// polluting canonical Status. Populated by show/list code paths via
// attachEffectiveStatusBulk; empty (and omitted) otherwise.
type Thing struct {
	ID              string                     `json:"id"`
	Title           string                     `json:"title"`
	Body            string                     `json:"body"`
	Status          string                     `json:"status"`
	EffectiveStatus string                     `json:"effective_status,omitempty"`
	Type            string                     `json:"type"`
	Subtype         string                     `json:"subtype,omitempty"`
	Outcome         string                     `json:"outcome,omitempty"`
	Conditions      string                     `json:"conditions,omitempty"`
	CreatedAt       string                     `json:"created_at"`
	UpdatedAt       string                     `json:"updated_at"`
	UpdatedBy       string                     `json:"updated_by,omitempty"`
	Properties      map[string]json.RawMessage `json:"properties,omitempty"`
	Edges           *EdgesByDirection          `json:"edges,omitempty"`
}

type CreateParams struct {
	Title      string                     `json:"title"`
	Body       string                     `json:"body"`
	Status     string                     `json:"status"`
	Type       string                     `json:"type"`
	Subtype    string                     `json:"subtype,omitempty"`
	Outcome    string                     `json:"outcome,omitempty"`
	Conditions string                     `json:"conditions,omitempty"`
	Properties map[string]json.RawMessage `json:"properties,omitempty"`
	// Message is recorded on the auto-written change row. Not stored on the
	// thing itself.
	Message string `json:"message,omitempty"`
}

// UpdateParams: nil fields are not changed. Properties are merged; a JSON null
// value deletes that key. Subtype is a pointer so callers can distinguish
// "leave unchanged" (nil) from "explicitly set" — including an explicit "" set,
// which is rejected when the row's type requires a subtype.
type UpdateParams struct {
	Title      *string                    `json:"title"`
	Body       *string                    `json:"body"`
	Status     *string                    `json:"status"`
	Type       *string                    `json:"type"`
	Subtype    *string                    `json:"subtype,omitempty"`
	Outcome    *string                    `json:"outcome,omitempty"`
	Conditions *string                    `json:"conditions,omitempty"`
	Properties map[string]json.RawMessage `json:"properties,omitempty"`
	// Message is recorded on the auto-written change row.
	Message string `json:"message,omitempty"`
}

// ListParams: Type and Subtype route to dedicated columns. Properties filter
// supports single or multi-value matching; each key maps to one or more
// acceptable JSON literals (any-of / OR).
type ListParams struct {
	Status     []string            `json:"status"`
	Type       []string            `json:"type,omitempty"`
	Subtype    []string            `json:"subtype,omitempty"`
	Properties map[string][]string `json:"properties,omitempty"`
	// Scope is the project boundary: any-of match against the multi-value
	// scope facet (a thing matches if its scope array contains any listed
	// value). Empty means no project filter — the all-projects view.
	Scope []string `json:"-"`
}

var likeEscaper = strings.NewReplacer("%", "\\%", "_", "\\_")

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
var validStatuses = []string{"observed", "planned", "active", "submitted", "done", "canceled"}

var validStatusesMsg = oxfordOr(validStatuses)

// liveStatuses is the non-terminal subset — work still in flight. It's the
// default filter for `list` (the closest analog to the old open-only default,
// ported to the new enum).
var liveStatuses = []string{"observed", "planned", "active", "submitted"}

// statusesRequiringOutcome are the post-`observed` states. A thing may not
// enter any of them without a non-empty outcome: outcome is the planned-gate's
// payload, generalized to every advanced status so an agent can't slip
// outcome-less work into `ready` by jumping observed → active directly. Recorded
// as a design call on the status-progression ticket (gate scope: planned +
// active + submitted, not planned-only).
var statusesRequiringOutcome = []string{"planned", "active", "submitted"}

func requiresOutcome(status string) bool { return slices.Contains(statusesRequiringOutcome, status) }

// validateOutcomeGate enforces "outcome required to advance past observed": a
// thing may not rest in a post-observed status without a non-empty outcome.
// Shared by the create and update paths so the gate can't drift between them —
// the same reason validateTerminalMessage is a shared helper. Whitespace-only
// outcomes count as empty.
func validateOutcomeGate(status, outcome string) error {
	if requiresOutcome(status) && strings.TrimSpace(outcome) == "" {
		return &ValidationError{
			Field:   "outcome",
			Message: fmt.Sprintf("required to enter status %q", status),
		}
	}
	return nil
}

// terminalStatuses require a message on the operation landing the thing
// there. done means landed; canceled means closed without landing. Both
// are provenance-critical transitions.
var terminalStatuses = []string{"done", "canceled"}

func isTerminalStatus(s string) bool { return slices.Contains(terminalStatuses, s) }

// validateTerminalMessage enforces "message required when work is being
// landed at a terminal value." The rule is scoped to type=work: records
// (decision, commentary) are created at done/canceled with no message, since
// the body *is* the record and a separate message would be double-entry.
// Called from CreateThing (status always present) and from UpdateThing only
// when p.Status is explicitly supplied — so a title-fix on an already-done
// thing does not need a fresh message. Whitespace-only messages count as empty.
func validateTerminalMessage(thingType, status, message string) error {
	if isRecordType(thingType) {
		return nil
	}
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

func validateStatus(s string) error {
	if !slices.Contains(validStatuses, s) {
		return &ValidationError{
			Field:   "status",
			Message: fmt.Sprintf("invalid value %q (must be %s)", s, validStatusesMsg),
		}
	}
	return nil
}

// Thing type enum — the collapsed taxonomy. Declaration order is the canonical
// order used in validation error messages.
//
//	work       — the thing-to-be-done. Carries status, outcome, conditions,
//	             edges, and an optional free-form subtype reading aid.
//	decision   — an explicit choice that constrains forward action. A record:
//	             created at status=done, no outcome, body is the record.
//	commentary — describes past/present state (wins, friction, observations).
//	             A record, never work, never picked up.
const (
	ThingTypeWork       = "work"
	ThingTypeDecision   = "decision"
	ThingTypeCommentary = "commentary"
)

var validThingTypes = []string{ThingTypeWork, ThingTypeDecision, ThingTypeCommentary}

// validThingTypesMsg renders the enum for error messages with an Oxford "or".
var validThingTypesMsg = oxfordOr(validThingTypes)

// legacyThingTypes are the pre-collapse type values. They're rejected with a
// migration hint rather than the generic "invalid value" message so an agent
// (or a stale skill) hitting the old vocabulary learns where it went.
var legacyTypeMigration = map[string]string{
	"issue": "work (subtype \"issue\")",
	"plan":  "work (subtype \"plan\")",
	"task":  "work",
	"note":  "work (subtype \"question\") or decision",
}

func validateType(s string) error {
	if slices.Contains(validThingTypes, s) {
		return nil
	}
	if hint, ok := legacyTypeMigration[s]; ok {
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

// isRecordType reports whether a type is a record (decision or commentary)
// rather than work. Records are created at a terminal status, carry no
// outcome, and never enter the progression — the body is the record. The
// terminal-message rule and the outcome gate both branch on this.
func isRecordType(thingType string) bool {
	return thingType == ThingTypeDecision || thingType == ThingTypeCommentary
}

// validateSubtype enforces the post-collapse subtype rule: subtype is a
// free-form reading aid (issue, plan, bug, idea, milestone, question, …)
// carried only by type=work. It has zero system behavior, so there's no
// allowlist — any non-blank string is accepted. Records (decision, commentary)
// carry no subtype: their identity is the top-level type.
func validateSubtype(thingType, subtype string) error {
	if subtype == "" {
		return nil
	}
	if thingType != ThingTypeWork {
		return &ValidationError{
			Field:   "subtype",
			Message: fmt.Sprintf("type %q does not accept a subtype", thingType),
		}
	}
	if strings.TrimSpace(subtype) == "" {
		return &ValidationError{
			Field:   "subtype",
			Message: "must not be blank",
		}
	}
	return nil
}

// validateRecordFields rejects work-lifecycle fields on record types. A
// decision or commentary carries no outcome and no conditions — the body is
// the record, and a separate success-criteria field would be meaningless. Work
// is unconstrained here; its outcome is governed by the planned-gate instead.
func validateRecordFields(thingType, outcome, conditions string) error {
	if !isRecordType(thingType) {
		return nil
	}
	if strings.TrimSpace(outcome) != "" {
		return &ValidationError{
			Field:   "outcome",
			Message: fmt.Sprintf("type %q is a record and carries no outcome", thingType),
		}
	}
	if strings.TrimSpace(conditions) != "" {
		return &ValidationError{
			Field:   "conditions",
			Message: fmt.Sprintf("type %q is a record and carries no conditions", thingType),
		}
	}
	return nil
}

// validateRecordStatus enforces that records rest only at a terminal status:
// done (the record is written) or canceled (retraction). They never walk the
// progression. Work is unconstrained by this check.
func validateRecordStatus(thingType, status string) error {
	if !isRecordType(thingType) {
		return nil
	}
	if !isTerminalStatus(status) {
		return &ValidationError{
			Field:   "status",
			Message: fmt.Sprintf("type %q is a record: must be at status done (or canceled for retraction), not %q", thingType, status),
		}
	}
	return nil
}

// deriveScope returns the JSON value to store for properties.scope on a new
// thing. Caller-supplied scope wins: a string is normalized to a single-element
// array; an array is kept (re-serialized to canonical shape). A JSON null is
// treated as "not supplied" — same convention SetProperties uses for delete —
// so derivation runs. When scope is absent it falls back to provenance keys
// already merged onto the payload: git_remote → cwd → "unknown". Always
// stored as a JSON array, per the multi_value=true facet declaration.
func deriveScope(props map[string]json.RawMessage) (json.RawMessage, error) {
	if raw, ok := props["scope"]; ok && !isJSONNull(raw) {
		var arr []string
		if err := json.Unmarshal(raw, &arr); err == nil {
			if len(arr) == 0 {
				return nil, &ValidationError{
					Field:   "properties.scope",
					Message: "must contain at least one value",
				}
			}
			b, _ := json.Marshal(arr)
			return b, nil
		}
		var s string
		if err := json.Unmarshal(raw, &s); err == nil {
			b, _ := json.Marshal([]string{s})
			return b, nil
		}
		return nil, &ValidationError{
			Field:   "properties.scope",
			Message: "must be a string or array of strings",
		}
	}
	readStr := func(key string) string {
		raw, ok := props[key]
		if !ok {
			return ""
		}
		var s string
		_ = json.Unmarshal(raw, &s)
		return s
	}
	scope := readStr("git_remote")
	if scope == "" {
		scope = readStr("cwd")
	}
	if scope == "" {
		scope = "unknown"
	}
	b, _ := json.Marshal([]string{scope})
	return b, nil
}

// rejectColumnProperties refuses keys inside properties that are really
// top-level columns. `type` / `kind` moved to compiled columns; `outcome` /
// `conditions` are first-class columns from the start. Accepting any of them
// through properties would silently bypass column validation and storage —
// for the migrated keys it would also land in a tombstoned-on-sight property
// row whose fresh updated_at would outvote migration 011's tombstone on sync.
func rejectColumnProperties(props map[string]json.RawMessage) error {
	if _, ok := props["type"]; ok {
		return &ValidationError{
			Field:   "properties.type",
			Message: "type must be supplied as top-level field, not properties.type",
		}
	}
	if _, ok := props["kind"]; ok {
		return &ValidationError{
			Field:   "properties.kind",
			Message: "kind must be supplied as top-level subtype field, not properties.kind",
		}
	}
	if _, ok := props["outcome"]; ok {
		return &ValidationError{
			Field:   "properties.outcome",
			Message: "outcome must be supplied as top-level field, not properties.outcome",
		}
	}
	if _, ok := props["conditions"]; ok {
		return &ValidationError{
			Field:   "properties.conditions",
			Message: "conditions must be supplied as top-level field, not properties.conditions",
		}
	}
	return nil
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

// validateTitle rejects titles containing control characters (C0: U+0000–U+001F,
// DEL: U+007F, C1: U+0080–U+009F). Titles are single-line display text; control
// characters cause rendering and parsing problems for agents and terminals.
func validateTitle(title string) error {
	for _, r := range title {
		if unicode.IsControl(r) {
			return &ValidationError{
				Field:   "title",
				Message: fmt.Sprintf("contains control character U+%04X", r),
			}
		}
	}
	return nil
}

const thingColumns = "id, title, body, status, type, subtype, created_at, updated_at, updated_by, outcome, conditions"

// thingColumnsT is thingColumns with `t.` alias prefixes for queries that JOIN
// things as `t`. Keep in lockstep with thingColumns and scanThing.
const thingColumnsT = "t.id, t.title, t.body, t.status, t.type, t.subtype, t.created_at, t.updated_at, t.updated_by, t.outcome, t.conditions"

func scanThing(stmt *sqlite.Stmt) Thing {
	subtype := ""
	if stmt.ColumnType(5) != sqlite.TypeNull {
		subtype = stmt.ColumnText(5)
	}
	outcome := ""
	if stmt.ColumnType(9) != sqlite.TypeNull {
		outcome = stmt.ColumnText(9)
	}
	conditions := ""
	if stmt.ColumnType(10) != sqlite.TypeNull {
		conditions = stmt.ColumnText(10)
	}
	return Thing{
		ID:         stmt.ColumnText(0),
		Title:      stmt.ColumnText(1),
		Body:       stmt.ColumnText(2),
		Status:     stmt.ColumnText(3),
		Type:       stmt.ColumnText(4),
		Subtype:    subtype,
		Outcome:    outcome,
		Conditions: conditions,
		CreatedAt:  FormatMS(stmt.ColumnInt64(6)),
		UpdatedAt:  FormatMS(stmt.ColumnInt64(7)),
		UpdatedBy:  stmt.ColumnText(8),
	}
}

// isoMS is the canonical timestamp format used across the DB layer: 24 chars,
// UTC, always 3 ms digits. Round-trips losslessly with epoch-ms integers.
const isoMS = "2006-01-02T15:04:05.000Z"

// FormatMS renders an epoch-ms timestamp as a canonical ISO8601 ms string.
// Returns "" for 0 — used as the empty sentinel.
func FormatMS(ms int64) string {
	if ms == 0 {
		return ""
	}
	return time.UnixMilli(ms).UTC().Format(isoMS)
}

// ParseMS is the inverse of FormatMS. Empty string parses to 0.
func ParseMS(s string) (int64, error) {
	if s == "" {
		return 0, nil
	}
	t, err := time.Parse(isoMS, s)
	if err != nil {
		return 0, err
	}
	return t.UnixMilli(), nil
}

// CreateThing inserts a new work thing — the surface behind `things new` and
// apply's `new` op. Type is optional and defaults to work; the record types
// (decision, commentary) are no longer created here — `things comment` is their
// one capture surface (see CreateComment). Status defaults to "observed".
// Supplying type inside properties is rejected — the top-level field is
// canonical.
func CreateThing(conn *sqlite.Conn, p CreateParams) (Thing, error) {
	// Records moved out of `new`: a comment is captured with `things comment`,
	// never typed into `new`. Tombstone-style hint, like the reserved 'kind'.
	if isRecordType(p.Type) {
		return Thing{}, &ValidationError{
			Field:   "type",
			Message: fmt.Sprintf("type %q is not created with `things new`; use `things comment` to capture a note (a comment subsumes the old decision/commentary types)", p.Type),
		}
	}
	if p.Type == "" {
		p.Type = ThingTypeWork
	}
	return createThing(conn, p, true)
}

// CreateComment captures a comment — the one user-facing note primitive,
// stored internally as a commentary record (status=done). It attaches via
// relates_to to each target id (zero targets leaves it floating in scope), all
// in one transaction. Title is optional: a comment's content is its body.
func CreateComment(conn *sqlite.Conn, p CreateParams, targetIDs []string) (Thing, error) {
	if strings.TrimSpace(p.Body) == "" && strings.TrimSpace(p.Title) == "" {
		return Thing{}, &ValidationError{Field: "body", Message: "a comment requires a body (or title)"}
	}
	p.Type = ThingTypeCommentary
	p.Status = "done"
	var created Thing
	err := WithTx(conn, func() error {
		t, err := createThing(conn, p, false)
		if err != nil {
			return err
		}
		created = t
		for _, tgt := range targetIDs {
			if _, err := CreateEdge(conn, t.ID, tgt, CreateEdgeParams{Type: "relates_to"}); err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		return Thing{}, err
	}
	return created, nil
}

// createThing is the shared insert worker. requireTitle gates the title-present
// check: work demands a title, a comment does not (its body is the content).
// Callers set p.Type before calling.
func createThing(conn *sqlite.Conn, p CreateParams, requireTitle bool) (Thing, error) {
	if requireTitle && p.Title == "" {
		return Thing{}, &ValidationError{Field: "title", Message: "required"}
	}
	if err := validateTitle(p.Title); err != nil {
		return Thing{}, err
	}

	if err := rejectColumnProperties(p.Properties); err != nil {
		return Thing{}, err
	}
	if err := validateType(p.Type); err != nil {
		return Thing{}, err
	}
	if err := validateSubtype(p.Type, p.Subtype); err != nil {
		return Thing{}, err
	}

	// Status defaults to observed (captured, no commitment). Records never reach
	// this worker with an empty status — CreateThing rejects record types and
	// CreateComment sets done explicitly — so there is no record default here.
	status := p.Status
	if status == "" {
		status = "observed"
	} else {
		if err := validateStatus(status); err != nil {
			return Thing{}, err
		}
		if err := validateRecordStatus(p.Type, status); err != nil {
			return Thing{}, err
		}
	}
	if err := validateRecordFields(p.Type, p.Outcome, p.Conditions); err != nil {
		return Thing{}, err
	}
	if err := validateTerminalMessage(p.Type, status, p.Message); err != nil {
		return Thing{}, err
	}
	if err := validateOutcomeGate(status, p.Outcome); err != nil {
		return Thing{}, err
	}

	scope, err := deriveScope(p.Properties)
	if err != nil {
		return Thing{}, err
	}
	// Clone so we don't mutate the caller's map: CreateParams is passed by
	// value but Properties is a reference, and callers in batch flows reuse
	// the same map across invocations.
	props := maps.Clone(p.Properties)
	if props == nil {
		props = map[string]json.RawMessage{}
	}
	props["scope"] = scope
	p.Properties = props

	nowMs := time.Now().UnixMilli()
	actor := provenance.CurrentActor()
	thing := Thing{
		ID:        id.New(),
		Title:     p.Title,
		Body:      p.Body,
		Status:    status,
		Type:      p.Type,
		CreatedAt: FormatMS(nowMs),
		UpdatedAt: FormatMS(nowMs),
		UpdatedBy: actor,
	}

	thing.Subtype = p.Subtype
	thing.Outcome = p.Outcome
	thing.Conditions = p.Conditions
	var subtypeArg any
	if p.Subtype != "" {
		subtypeArg = p.Subtype
	}
	// outcome / conditions store NULL when empty, keeping absence honest and
	// distinguishable from a deliberately-empty string (mirrors subtype).
	var outcomeArg, conditionsArg any
	if p.Outcome != "" {
		outcomeArg = p.Outcome
	}
	if p.Conditions != "" {
		conditionsArg = p.Conditions
	}
	err = WithTx(conn, func() error {
		if err := Exec(conn,
			"INSERT INTO things (id, title, body, status, type, subtype, created_at, updated_at, updated_by, outcome, conditions) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
			thing.ID, thing.Title, thing.Body, thing.Status, thing.Type, subtypeArg, nowMs, nowMs, actor, outcomeArg, conditionsArg,
		); err != nil {
			return err
		}
		if err := SetProperties(conn, thing.ID, p.Properties); err != nil {
			return err
		}
		return AppendChange(conn, Change{
			SubjectKind: SubjectKindThing,
			ThingID:     thing.ID,
			Actor:       actor,
			Op:          ChangeOpCreate,
			Diff:        buildCreateDiff(thing, p.Properties),
			Message:     p.Message,
			Context:     provenance.CurrentContext(),
		})
	})
	if err != nil {
		return Thing{}, fmt.Errorf("create thing: %w", err)
	}

	for k, v := range p.Properties {
		if isJSONNull(v) {
			continue
		}
		if thing.Properties == nil {
			thing.Properties = map[string]json.RawMessage{}
		}
		thing.Properties[k] = v
	}
	return thing, nil
}

func GetThing(conn *sqlite.Conn, thingID string) (Thing, error) {
	var thing Thing
	var found bool
	err := QueryRow(conn,
		"SELECT "+thingColumns+" FROM things WHERE id = ?",
		func(stmt *sqlite.Stmt) error {
			thing = scanThing(stmt)
			found = true
			return nil
		},
		thingID,
	)
	if err != nil {
		return Thing{}, fmt.Errorf("get thing: %w", err)
	}
	if !found {
		return Thing{}, &NotFoundError{Kind: KindThing, ID: thingID}
	}
	if err := loadProperties(conn, &thing); err != nil {
		return Thing{}, err
	}
	if err := loadEdges(conn, &thing); err != nil {
		return Thing{}, err
	}
	thing.EffectiveStatus = deriveEffectiveStatus(thing, derivationFromEdges(thing))
	return thing, nil
}

// GetThingByPrefix resolves a prefix to a single thing.
// Returns an error if the prefix is ambiguous or matches nothing.
func GetThingByPrefix(conn *sqlite.Conn, prefix string) (Thing, error) {
	prefix = strings.ToLower(prefix) // IDs are always lowercase

	var things []Thing
	escaped := likeEscaper.Replace(prefix)
	err := Query(conn,
		"SELECT "+thingColumns+" FROM things WHERE id LIKE ? || '%' ESCAPE '\\' LIMIT 2",
		func(stmt *sqlite.Stmt) error {
			things = append(things, scanThing(stmt))
			return nil
		},
		escaped,
	)
	if err != nil {
		return Thing{}, fmt.Errorf("get thing by prefix: %w", err)
	}
	if len(things) == 0 {
		return Thing{}, &NotFoundError{Kind: KindThing, ID: prefix}
	}
	if len(things) > 1 {
		return Thing{}, &AmbiguousPrefixError{Prefix: prefix, Matches: []string{things[0].ID, things[1].ID}}
	}
	thing := things[0]
	if err := loadProperties(conn, &thing); err != nil {
		return Thing{}, err
	}
	if err := loadEdges(conn, &thing); err != nil {
		return Thing{}, err
	}
	thing.EffectiveStatus = deriveEffectiveStatus(thing, derivationFromEdges(thing))
	return thing, nil
}

// ListThings returns things matching the given filters. Defaults to the live
// (non-terminal) set — everything still in flight, excluding done/canceled.
func ListThings(conn *sqlite.Conn, p ListParams) ([]Thing, error) {
	if len(p.Status) == 0 {
		p.Status = slices.Clone(liveStatuses)
	}

	for _, s := range p.Status {
		if err := validateStatus(s); err != nil {
			return nil, err
		}
	}
	for k, vals := range p.Properties {
		if len(vals) == 0 {
			return nil, &ValidationError{
				Field:   "properties." + k,
				Message: "filter array must not be empty",
			}
		}
		for _, v := range vals {
			if !json.Valid([]byte(v)) {
				return nil, &ValidationError{
					Field:   "properties." + k,
					Message: "invalid JSON value",
				}
			}
		}
	}

	statusPlaceholders := make([]string, len(p.Status))
	argCap := len(p.Status) + len(p.Type) + len(p.Subtype) + len(p.Properties) + len(p.Scope)
	for _, vals := range p.Properties {
		argCap += len(vals)
	}
	args := make([]any, 0, argCap)
	for i, s := range p.Status {
		statusPlaceholders[i] = "?"
		args = append(args, s)
	}

	var q strings.Builder
	q.WriteString("SELECT " + thingColumns + " FROM things WHERE status IN (")
	q.WriteString(strings.Join(statusPlaceholders, ", "))
	q.WriteString(")")
	if len(p.Type) > 0 {
		ph := make([]string, len(p.Type))
		for i, t := range p.Type {
			ph[i] = "?"
			args = append(args, t)
		}
		q.WriteString(" AND type IN (")
		q.WriteString(strings.Join(ph, ", "))
		q.WriteString(")")
	}
	if len(p.Subtype) > 0 {
		ph := make([]string, len(p.Subtype))
		for i, s := range p.Subtype {
			ph[i] = "?"
			args = append(args, s)
		}
		q.WriteString(" AND subtype IN (")
		q.WriteString(strings.Join(ph, ", "))
		q.WriteString(")")
	}
	for k, vals := range p.Properties {
		args = append(args, k)
		valPh := make([]string, len(vals))
		for i, v := range vals {
			valPh[i] = "?"
			args = append(args, v)
		}
		q.WriteString(" AND EXISTS (SELECT 1 FROM properties WHERE properties.thing_id = things.id AND key = ? AND value IN (")
		q.WriteString(strings.Join(valPh, ", "))
		q.WriteString("))")
	}
	if len(p.Scope) > 0 {
		q.WriteString(" AND ")
		q.WriteString(scopeMatchSQL("things.id", len(p.Scope)))
		for _, s := range p.Scope {
			args = append(args, s)
		}
	}
	q.WriteString(" ORDER BY created_at ASC")

	var things []Thing
	err := Query(conn, q.String(),
		func(stmt *sqlite.Stmt) error {
			things = append(things, scanThing(stmt))
			return nil
		},
		args...,
	)
	if err != nil {
		return nil, fmt.Errorf("list things: %w", err)
	}
	if err := attachPropertiesBulk(conn, things); err != nil {
		return nil, err
	}
	if err := attachEffectiveStatusBulk(conn, things); err != nil {
		return nil, err
	}
	return things, nil
}

// UpdateThing applies a partial update and returns the full thing after.
func UpdateThing(conn *sqlite.Conn, thingID string, p UpdateParams) (Thing, error) {
	if p.Title == nil && p.Body == nil && p.Status == nil && p.Type == nil && p.Subtype == nil && p.Outcome == nil && p.Conditions == nil && p.Properties == nil {
		return Thing{}, &EmptyUpdateError{}
	}

	if p.Title != nil {
		if err := validateTitle(*p.Title); err != nil {
			return Thing{}, err
		}
	}

	if p.Status != nil {
		if err := validateStatus(*p.Status); err != nil {
			return Thing{}, err
		}
		// Terminal-message validation needs the resulting type (the rule is
		// scoped to work), which isn't known until we load `before` inside the
		// transaction — see below.
	}

	if p.Type != nil {
		if err := validateType(*p.Type); err != nil {
			return Thing{}, err
		}
	}

	if err := rejectColumnProperties(p.Properties); err != nil {
		return Thing{}, err
	}

	actor := provenance.CurrentActor()
	err := WithTx(conn, func() error {
		before, err := GetThing(conn, thingID)
		if err != nil {
			return err
		}

		resultType := before.Type
		if p.Type != nil {
			resultType = *p.Type
		}
		resultSubtype := before.Subtype
		if p.Subtype != nil {
			resultSubtype = *p.Subtype
		}
		if err := validateSubtype(resultType, resultSubtype); err != nil {
			return err
		}
		resultStatus := before.Status
		if p.Status != nil {
			resultStatus = *p.Status
		}
		// Records (decision, commentary) rest only at a terminal status and
		// carry no outcome/conditions. Enforced against the merged result so a
		// type change into a record validates the same as a fresh create.
		if err := validateRecordStatus(resultType, resultStatus); err != nil {
			return err
		}
		resultOutcome := before.Outcome
		if p.Outcome != nil {
			resultOutcome = *p.Outcome
		}
		resultConditions := before.Conditions
		if p.Conditions != nil {
			resultConditions = *p.Conditions
		}
		if err := validateRecordFields(resultType, resultOutcome, resultConditions); err != nil {
			return err
		}
		// Terminal-message rule, scoped to work: only fires when this update
		// supplies a status (a title-fix on an already-done thing needs no
		// fresh message) and the resulting type is work.
		if p.Status != nil {
			if err := validateTerminalMessage(resultType, resultStatus, p.Message); err != nil {
				return err
			}
		}
		// Outcome gate: a thing may not rest in a post-observed status without
		// an outcome. Only fires when this update touches status or outcome, so
		// an unrelated edit (e.g. a title fix) to a legacy outcome-less row is
		// not retroactively blocked — the gate is on transitions, not a stored
		// invariant swept over every write.
		if p.Status != nil || p.Outcome != nil {
			if err := validateOutcomeGate(resultStatus, resultOutcome); err != nil {
				return err
			}
		}

		var sets []string
		var args []any
		if p.Title != nil {
			sets = append(sets, "title = ?")
			args = append(args, *p.Title)
		}
		if p.Body != nil {
			sets = append(sets, "body = ?")
			args = append(args, *p.Body)
		}
		if p.Status != nil {
			sets = append(sets, "status = ?")
			args = append(args, *p.Status)
		}
		if p.Type != nil {
			sets = append(sets, "type = ?")
			args = append(args, *p.Type)
		}
		if p.Subtype != nil {
			sets = append(sets, "subtype = ?")
			if *p.Subtype == "" {
				args = append(args, nil)
			} else {
				args = append(args, *p.Subtype)
			}
		}
		if p.Outcome != nil {
			sets = append(sets, "outcome = ?")
			if *p.Outcome == "" {
				args = append(args, nil)
			} else {
				args = append(args, *p.Outcome)
			}
		}
		if p.Conditions != nil {
			sets = append(sets, "conditions = ?")
			if *p.Conditions == "" {
				args = append(args, nil)
			} else {
				args = append(args, *p.Conditions)
			}
		}
		sets = append(sets, "updated_at = ?", "updated_by = ?")
		args = append(args, time.Now().UnixMilli(), actor, thingID)
		if err := Exec(conn,
			"UPDATE things SET "+strings.Join(sets, ", ")+" WHERE id = ?",
			args...,
		); err != nil {
			return err
		}
		if err := SetProperties(conn, thingID, p.Properties); err != nil {
			return err
		}
		return AppendChange(conn, Change{
			SubjectKind: SubjectKindThing,
			ThingID:     thingID,
			Actor:       actor,
			Op:          ChangeOpUpdate,
			Diff:        buildUpdateDiff(before, p),
			Message:     p.Message,
			Context:     provenance.CurrentContext(),
		})
	})
	if err != nil {
		return Thing{}, fmt.Errorf("update thing: %w", err)
	}

	return GetThing(conn, thingID)
}

func loadEdges(conn *sqlite.Conn, t *Thing) error {
	edges, err := GetEdges(conn, t.ID)
	if err != nil {
		return err
	}
	t.Edges = edges
	return nil
}

func loadProperties(conn *sqlite.Conn, t *Thing) error {
	props, err := GetProperties(conn, t.ID)
	if err != nil {
		return err
	}
	if len(props) > 0 {
		t.Properties = props
	}
	return nil
}

// attachPropertiesBulk loads properties for many things in a single query.
func attachPropertiesBulk(conn *sqlite.Conn, things []Thing) error {
	if len(things) == 0 {
		return nil
	}
	byID := make(map[string]*Thing, len(things))
	placeholders := make([]string, len(things))
	args := make([]any, len(things))
	for i := range things {
		byID[things[i].ID] = &things[i]
		placeholders[i] = "?"
		args[i] = things[i].ID
	}
	q := "SELECT thing_id, key, value FROM properties WHERE thing_id IN (" +
		strings.Join(placeholders, ", ") + ") AND deleted_at IS NULL ORDER BY thing_id, key"
	return Query(conn, q, func(stmt *sqlite.Stmt) error {
		t := byID[stmt.ColumnText(0)]
		if t == nil {
			return nil
		}
		if t.Properties == nil {
			t.Properties = map[string]json.RawMessage{}
		}
		t.Properties[stmt.ColumnText(1)] = json.RawMessage(stmt.ColumnText(2))
		return nil
	}, args...)
}
