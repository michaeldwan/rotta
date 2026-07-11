package db

import (
	"encoding/json"
	"fmt"
	"slices"
	"strings"
	"time"

	"github.com/invopop/jsonschema"
	"zombiezen.com/go/sqlite"

	"github.com/michaeldwan/things/internal/id"
	"github.com/michaeldwan/things/internal/jsonutil"
	"github.com/michaeldwan/things/internal/provenance"
)

// Thing is a trackable work item.
//
// Frontier is a derived field exposing runtime reality without
// polluting canonical Status. Populated by show/list code paths via
// attachFrontierBulk. FrontierReasons names the edge sources responsible
// for a blocked Frontier; only the blocked case populates it.
type Thing struct {
	ID              string           `json:"id"`
	Title           string           `json:"title"`
	Body            string           `json:"body"`
	Status          Status           `json:"status"`
	Frontier        Frontier         `json:"frontier,omitempty"`
	FrontierReasons []FrontierReason `json:"frontier_reasons,omitempty"`
	Subtype         string           `json:"subtype,omitempty"`
	Priority        int              `json:"priority"`
	CreatedAt       string           `json:"created_at"`
	UpdatedAt       string           `json:"updated_at"`
	CreatedBy       string           `json:"created_by,omitempty"`
	UpdatedBy       string           `json:"updated_by,omitempty"`
	CreatedHost     string           `json:"created_host,omitempty"`
	UpdatedHost     string           `json:"updated_host,omitempty"`
	CreatedSession  string           `json:"created_session,omitempty"`
	UpdatedSession  string           `json:"updated_session,omitempty"`
	// CreatedIdentity/UpdatedIdentity are the composite glance render of the
	// create/update identity twins — `actor@host · session` (no ` · session`
	// suffix for a human write, where session is empty). Derived from the columns
	// above, populated by scanThing; empty (and omitted) when the actor is unset.
	CreatedIdentity string `json:"created_identity,omitempty"`
	UpdatedIdentity string `json:"updated_identity,omitempty"`
	// Scopes are the thing's typed scope identifiers (kind:value, e.g.
	// git:github.com/acme/widgets), persisted to the things.scopes column as a
	// JSON array. Stamped at create time from the resolved project or a
	// caller-supplied set; never read from properties.
	Scopes     []string                   `json:"scopes,omitempty"`
	Properties map[string]json.RawMessage `json:"properties,omitempty"`
	Edges      *EdgesByDirection          `json:"edges,omitempty"`
	// Goals are the thing's declared goals with their derived review state, read
	// from goals_current and ordered by position. Populated by hydrateThing (show,
	// tree root, mutation results), attachGoalsBulk (list), and view.Subtree (tree
	// descendants). Empty (and omitted) for a thing with no goals.
	Goals []Goal `json:"goals,omitempty"`
}

// FormatIdentity renders a per-write identity as the composite glance string
// `actor@host · session`. The ` · session` suffix is dropped when session is
// empty — a human write goes through as `md@host`, an agent write as
// `claude-code/<ver>@host · <sess>`. host is omitted (no `@`) when empty, so a
// legacy row with only an actor renders as the bare actor. Returns "" when actor
// is empty, so the caller can omit the field entirely.
func FormatIdentity(actor, host, session string) string {
	if actor == "" {
		return ""
	}
	s := actor
	if host != "" {
		s += "@" + host
	}
	if session != "" {
		s += " · " + session
	}
	return s
}

type CreateParams struct {
	Title   string     `json:"title"`
	Body    ProseField `json:"body"`
	Status  Status     `json:"status,omitempty"`
	Subtype string     `json:"subtype,omitempty"`
	// Goals are the thing's declared goals, authored in this create. A thing
	// entering a declaration-requiring status (planned/active/submitted) needs at
	// least one. Goals author in payload order (or by explicit
	// position; see orderGoalDeclarations) at contiguous positions 1..N.
	Goals []GoalDeclaration `json:"goals,omitempty"`
	// Priority is a bounded signed integer {-1,0,1}: 1 = more important, 0 =
	// normal, -1 = less. nil leaves the column at its DEFAULT 0; a supplied value
	// is validated to the bound schema-first (constrainPriority in
	// internal/db/schema_extend.go).
	Priority *int `json:"priority,omitempty"`
	// Scopes is the caller-supplied typed-scope write path onto the things.scopes
	// column. Bare values are classified by the shared classifier;
	// already-typed kind:value ids are kept.
	// When non-empty it wins over provenance: stampProvenanceScope only fills the
	// resolved project when the caller left this empty.
	Scopes     []string                   `json:"scopes,omitempty"`
	Properties map[string]json.RawMessage `json:"properties,omitempty"`
	// Message is required by the schema when Status is terminal. It is not stored
	// on the thing; terminal creates route it to a status-transition comment, the
	// same as UpdateThing.
	Message string `json:"message,omitempty"`
}

// JSONSchemaExtend applies the property-level constraints reflection alone
// can't express (ApplyCreateConstraints) and the two create-path gates
// (CreatePathGates): title is the only required field — status and
// goals are conditionally required through the storage gate, not
// unconditionally.
func (CreateParams) JSONSchemaExtend(s *jsonschema.Schema) {
	ApplyCreateConstraints(s)
	s.Required = []string{"title"}
	s.AllOf = CreatePathGates()
}

// UpdateParams: nil fields are not changed. Properties are merged; a JSON null
// value deletes that key. Subtype is a pointer so callers can distinguish
// "leave unchanged" (nil) from "explicitly set" — including an explicit "" set.
type UpdateParams struct {
	// Every field carries omitempty: a nil pointer is "leave unchanged", and
	// without omitempty it would marshal as an explicit JSON null —
	// schema.Validate re-marshals a decoded UpdateParams to check it against
	// the compiled schema, and null satisfies none of these fields' schemas
	// (a string pattern, an enum, or the prose oneOf), so an unset field would
	// wrongly fail validation.
	Title   *string     `json:"title,omitempty"`
	Body    *ProseField `json:"body,omitempty"`
	Status  *Status     `json:"status,omitempty"`
	Subtype *string     `json:"subtype,omitempty"`
	// Goals, when non-nil, is a merge payload reconciled entry-by-entry into the
	// thing's live goals (ReconcileGoals): match by id to edit/remove/stamp,
	// no id to append. Goals it doesn't name keep their identity, rank, stamps,
	// and approval — omission never deletes. A nil slice leaves goals untouched;
	// an empty array is a no-op. A pointer so absent (leave) stays distinct from
	// `[]` (an explicit, if empty, merge) through decode and the schema re-marshal.
	Goals *[]GoalDeclaration `json:"goals,omitempty"`
	// Priority is a pointer so callers can distinguish "leave unchanged" (nil)
	// from "set" — a supplied value is validated to {-1,0,1} schema-first
	// (constrainPriority in internal/db/schema_extend.go).
	Priority   *int                       `json:"priority,omitempty"`
	Properties map[string]json.RawMessage `json:"properties,omitempty"`
	// Message, when supplied alongside a Status field, is routed to a comment
	// homed on the thing and tagged with the from→to transition (see UpdateThing);
	// it is not written to the change row. A message on a non-status update is
	// ignored.
	Message string `json:"message,omitempty"`
	// IfStatus, when non-nil, guards the update on the row still holding this
	// status: a compare-and-swap on the status value. The check runs in-tx
	// against the freshly-read `before` row, so it's conditional on the live
	// status, not a stale read outside the transaction. A mismatch returns
	// StatusConflictError and rolls the update back. nil means no guard
	// (last-writer-wins, the CLI default). Not a stored field.
	IfStatus *Status `json:"-"`
}

// JSONSchemaExtend applies the update patch constraints. Every field is still
// optional, so there is no required list and no create-path gate here: the
// applier overlays the patch onto the stored row and validates that merged
// document against the create schema before calling UpdateThing.
func (UpdateParams) JSONSchemaExtend(s *jsonschema.Schema) {
	ApplyUpdateConstraints(s)
	s.Required = nil
}

// ListParams: Subtype routes to a dedicated column. Properties filter supports
// single or multi-value matching; each key maps to one or more acceptable JSON
// literals (any-of / OR).
type ListParams struct {
	Status     []Status            `json:"status"`
	Subtype    []string            `json:"subtype,omitempty"`
	Priority   *PriorityFilter     `json:"-"`
	Properties map[string][]string `json:"properties,omitempty"`
	// Frontier post-filters on the derived frontier value, applied after
	// Status has already selected the underlying row set — it narrows WITHIN
	// that result rather than widening it. Selecting a frontier value outside
	// the default live-status prefilter (e.g. a mirrored terminal frontier)
	// requires also widening Status. Empty means no frontier predicate.
	Frontier []Frontier `json:"-"`
	// Scope is the project boundary: any-of match against the things.scopes
	// column (a thing matches if its scopes array contains any listed
	// value). Empty means no project filter — the all-projects view.
	Scope []string `json:"-"`
	// Search is a query parsed from the filter JSON in the CLI (like Scope).
	// Split on whitespace; a thing matches when ANY term is a case-insensitive
	// substring of its title/body, a goal's outcome/verification, or any
	// non-deleted comment's title/body. ID-looking terms of at least IDSearchPrefixMin chars
	// also match thing IDs by prefix only. Empty means no search predicate.
	Search string `json:"-"`
}

// PriorityFilter restricts a list to rows whose priority column matches. It is
// either a membership set (Values, e.g. [1,-1] — match any listed value) or an
// inclusive range (Min/Max, either bound optional). The two forms are mutually
// exclusive; the CLI parser picks one based on the JSON shape (array vs object).
type PriorityFilter struct {
	Values []int
	Min    *int
	Max    *int
}

// predicate renders the SQL WHERE fragment (relative to column alias `col`) and
// its args. Returns an empty string when the filter constrains nothing.
func (f *PriorityFilter) predicate(col string) (string, []any) {
	if len(f.Values) > 0 {
		return inClause(col, f.Values)
	}
	var preds []string
	var args []any
	if f.Min != nil {
		preds = append(preds, col+" >= ?")
		args = append(args, *f.Min)
	}
	if f.Max != nil {
		preds = append(preds, col+" <= ?")
		args = append(args, *f.Max)
	}
	return strings.Join(preds, " AND "), args
}

// inClause renders `<col> IN (?, ?, …)` and the bound args for vals, using
// positional placeholders (never interpolating values). Returns "", nil for an
// empty slice so callers omit the clause.
func inClause[T any](col string, vals []T) (string, []any) {
	if len(vals) == 0 {
		return "", nil
	}
	ph := strings.Repeat("?, ", len(vals))
	args := make([]any, len(vals))
	for i, v := range vals {
		args[i] = v
	}
	return col + " IN (" + ph[:len(ph)-2] + ")", args
}

const thingColumns = "id, title, body, status, subtype, created_at, updated_at, updated_by, priority, created_by, created_host, updated_host, created_session, updated_session, scopes"

// thingColumnsT is thingColumns with `t.` alias prefixes for queries that JOIN
// things as `t`. Keep in lockstep with thingColumns and scanThing.
const thingColumnsT = "t.id, t.title, t.body, t.status, t.subtype, t.created_at, t.updated_at, t.updated_by, t.priority, t.created_by, t.created_host, t.updated_host, t.created_session, t.updated_session, t.scopes"

// ColumnKeys returns the names of the things columns, derived from thingColumns
// so it can't drift. A properties-bag key matching one of these would silently
// shadow the real column, so the input schema (constrainPropertiesBag in
// internal/db/schema_extend.go, sourced from ReservedPropertyKeys) rejects them.
func ColumnKeys() []string { return strings.Split(thingColumns, ", ") }

func scanThing(stmt *sqlite.Stmt) Thing {
	subtype := ""
	if stmt.ColumnType(4) != sqlite.TypeNull {
		subtype = stmt.ColumnText(4)
	}
	t := Thing{
		ID:             stmt.ColumnText(0),
		Title:          stmt.ColumnText(1),
		Body:           stmt.ColumnText(2),
		Status:         Status(stmt.ColumnText(3)),
		Subtype:        subtype,
		Priority:       int(stmt.ColumnInt64(8)),
		CreatedAt:      FormatMS(stmt.ColumnInt64(5)),
		UpdatedAt:      FormatMS(stmt.ColumnInt64(6)),
		UpdatedBy:      stmt.ColumnText(7),
		CreatedBy:      stmt.ColumnText(9),
		CreatedHost:    stmt.ColumnText(10),
		UpdatedHost:    stmt.ColumnText(11),
		CreatedSession: stmt.ColumnText(12),
		UpdatedSession: stmt.ColumnText(13),
	}
	t.CreatedIdentity = FormatIdentity(t.CreatedBy, t.CreatedHost, t.CreatedSession)
	t.UpdatedIdentity = FormatIdentity(t.UpdatedBy, t.UpdatedHost, t.UpdatedSession)
	// scopes is a NOT NULL JSON array (DEFAULT '[]') of typed ids, only ever
	// written via json.Marshal of normalizeScopes' output. An empty array scans
	// to a nil slice, so the omitempty field drops out of the JSON render. A
	// non-empty value that fails to parse means the column invariant is already
	// broken (corruption, or a write that bypassed createThing); silently
	// degrading to nil would drop the thing out of every scope filter, so fail
	// loudly instead — scanThing has no error return, and a corrupt column is
	// not recoverable here.
	if raw := stmt.ColumnText(14); raw != "" {
		if err := json.Unmarshal([]byte(raw), &t.Scopes); err != nil {
			panic(fmt.Sprintf("scanThing: malformed things.scopes for %s: %v", t.ID, err))
		}
	}
	return t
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
// apply's `new` op. A comment is captured with `things comment` (see
// CreateComment), never typed into `new`. Status defaults to "observed".
func CreateThing(conn *sqlite.Conn, p CreateParams) (Thing, error) {
	return createThing(conn, p)
}

// createThing is the shared insert worker. Schema validation owns enum
// membership, required fields, priority range, reserved-property keys, and the
// terminal-message gate. Storage keeps the checks that need runtime state or
// Go-only values: the declaration gate (which counts goal rows), the title
// control-character scan, subtype validation, and the prose-resolved-by-storage-time
// invariant.
func createThing(conn *sqlite.Conn, p CreateParams) (Thing, error) {
	if err := validateTitle(p.Title); err != nil {
		return Thing{}, err
	}
	if err := validateSubtype(p.Subtype); err != nil {
		return Thing{}, err
	}

	// Status defaults to observed (captured, no commitment).
	status := p.Status
	if status == "" {
		status = StatusObserved
	}
	if err := requireResolved(p.Body); err != nil {
		return Thing{}, err
	}
	// Declaration gate: entering a post-observed status needs at least one
	// declared goal. On create the thing has no prior goals, so the authored set
	// is the whole count.
	if StatusRequiresDeclaration(status) && len(p.Goals) == 0 {
		return Thing{}, goalDeclarationError(status)
	}

	// Normalize the caller-supplied scopes onto the column: already-typed
	// kind:value ids are kept, bare values classified by the shared classifier.
	// No provenance fallback here — stampProvenanceScope owns filling the
	// resolved project when the caller supplied nothing.
	scopes, err := normalizeScopes(p.Scopes)
	if err != nil {
		return Thing{}, err
	}
	scopesJSON, err := json.Marshal(scopes)
	if err != nil {
		return Thing{}, err
	}

	nowMs := time.Now().UnixMilli()
	actor := provenance.CurrentActor()
	host := provenance.CurrentHost()
	session := provenance.CurrentSession()
	thing := Thing{
		ID:             id.New(),
		Title:          p.Title,
		Body:           p.Body.Literal(),
		Status:         status,
		CreatedAt:      FormatMS(nowMs),
		UpdatedAt:      FormatMS(nowMs),
		CreatedBy:      actor,
		UpdatedBy:      actor,
		CreatedHost:    host,
		UpdatedHost:    host,
		CreatedSession: session,
		UpdatedSession: session,
	}
	thing.CreatedIdentity = FormatIdentity(actor, host, session)
	thing.UpdatedIdentity = thing.CreatedIdentity

	thing.Subtype = p.Subtype
	// priority stores the column DEFAULT (0) when unspecified; reflect that on the
	// returned thing so it matches what a subsequent read scans back.
	priority := 0
	if p.Priority != nil {
		priority = *p.Priority
	}
	thing.Priority = priority
	thing.Scopes = scopes
	var subtypeArg any
	if p.Subtype != "" {
		subtypeArg = p.Subtype
	}
	err = WithTx(conn, func() error {
		if err := Exec(conn,
			"INSERT INTO things (id, title, body, status, subtype, created_at, updated_at, updated_by, priority, created_by, created_host, updated_host, created_session, updated_session, scopes) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
			thing.ID, thing.Title, thing.Body, thing.Status, subtypeArg, nowMs, nowMs, actor, priority, actor, host, host, session, session, string(scopesJSON),
		); err != nil {
			return err
		}
		if err := SetProperties(conn, thing.ID, p.Properties); err != nil {
			return err
		}
		if err := AuthorGoals(conn, thing.ID, p.Goals); err != nil {
			return err
		}
		// Route a terminal-create's required message to a tagged comment, mirroring
		// UpdateThing. The schema requires a message on a done/canceled create;
		// without this it would land nowhere now that
		// changes.message is gone. The gate is the terminal status, not just a
		// non-empty message: a non-terminal create's message has no transition to
		// tag (the gate only fires on terminal), so routing it would invent a
		// status-transition comment for a flip that never happened. There is no
		// prior status on create, so from_status is empty and to_status is the
		// terminal status. The comment is homed on the thing.
		if isTerminalStatus(status) && strings.TrimSpace(p.Message) != "" {
			if _, err := CreateComment(conn, CreateCommentParams{
				Body:     p.Message,
				ToStatus: status,
			}, []string{thing.ID}); err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		return Thing{}, fmt.Errorf("create thing: %w", err)
	}

	for k, v := range p.Properties {
		if jsonutil.IsNull(v) {
			continue
		}
		if thing.Properties == nil {
			thing.Properties = map[string]json.RawMessage{}
		}
		thing.Properties[k] = v
	}
	// Reflect the authored goals (with derived state) onto the confirmation, so a
	// create echoes goals the same way GetThing → hydrateThing does on read.
	// Loaded before frontier derivation below, which reads thing.Goals to gate
	// readiness on goal approval.
	goals, err := GetGoals(conn, thing.ID)
	if err != nil {
		return Thing{}, err
	}
	thing.Goals = goals
	// Read frontier onto the returned row so the mutation confirmation carries it
	// uniformly with update (which gets it via GetThing → hydrateThing). A freshly
	// created thing has no incoming edges, so the view reduces to: actionable with
	// all goals approved → ready, otherwise mirror the status (a freshly created
	// planned thing has only just-declared goals, so it reads blocked, not ready).
	frontier, reasons, err := frontierForThing(conn, thing.ID)
	if err != nil {
		return Thing{}, err
	}
	thing.Frontier, thing.FrontierReasons = frontier, reasons
	return thing, nil
}

func GetThing(conn *sqlite.Conn, thingID string) (Thing, error) {
	var thing Thing
	var found bool
	err := QueryRow(conn,
		"SELECT "+thingColumns+" FROM things_live WHERE id = ?",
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
	return hydrateThing(conn, thing)
}

// searchMatchSQL renders one term's predicate for the free-text search filter: a
// case-insensitive substring match (instr(lower(col), lower(?)) > 0) against a
// thing's own prose, its live goals, and its non-deleted comments. tbl is the
// things table/view alias (e.g. "things_live"). It emits 6 positional
// placeholders in this order — title, body, goal-outcome, goal-verification,
// comment-title, comment-body — so the caller must append the term 6 times, once
// per placeholder. Mirrors scopeMatchSQL.
func searchMatchSQL(tbl string) string {
	return "instr(lower(" + tbl + ".title), lower(?)) > 0" +
		" OR instr(lower(" + tbl + ".body), lower(?)) > 0" +
		" OR EXISTS (SELECT 1 FROM goals_current g WHERE g.thing_id = " + tbl + ".id" +
		" AND (instr(lower(g.outcome), lower(?)) > 0 OR instr(lower(g.verification), lower(?)) > 0))" +
		" OR EXISTS (SELECT 1 FROM comments c WHERE c.thing_id = " + tbl + ".id" +
		" AND c.deleted_at IS NULL" +
		" AND (instr(lower(c.title), lower(?)) > 0 OR instr(lower(c.body), lower(?)) > 0))"
}

// searchTermArgs is the count of positional placeholders searchMatchSQL emits per
// term; the caller appends the term this many times.
const searchTermArgs = 6

// IDSearchPrefixMin is the shortest Search term treated as an ID prefix. It
// mirrors the web client's idPrefixMatches floor: two chars is enough for quick
// jump while keeping one-letter text searches from matching IDs by accident.
const IDSearchPrefixMin = 2

// IDSearchPrefix returns the normalized prefix for an ID-prefix search term.
// It is intentionally stricter than text search: IDs are matched by prefix
// only, and only for terms made entirely of the generated ID alphabet.
func IDSearchPrefix(term string) (string, bool) {
	term = strings.ToLower(strings.TrimSpace(term))
	if len(term) < IDSearchPrefixMin {
		return "", false
	}
	for _, r := range term {
		switch {
		case r >= '0' && r <= '9':
		case r >= 'a' && r <= 'h':
		case r >= 'j' && r <= 'k':
		case r >= 'm' && r <= 'n':
		case r >= 'p' && r <= 't':
		case r >= 'v' && r <= 'z':
		default:
			return "", false
		}
	}
	return term, true
}

// ListThings returns things matching the given filters. Defaults to the live
// (non-terminal) set — everything still in flight, excluding done/canceled.
func ListThings(conn *sqlite.Conn, p ListParams) ([]Thing, error) {
	if len(p.Status) == 0 {
		p.Status = liveStatuses
	}

	for _, s := range p.Status {
		if err := validateStatus(s); err != nil {
			return nil, err
		}
	}
	for _, f := range p.Frontier {
		if err := validateFrontier(f); err != nil {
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

	searchTerms := strings.Fields(p.Search)
	idPrefixTerms := make(map[string]string, len(searchTerms))
	for _, term := range searchTerms {
		if prefix, ok := IDSearchPrefix(term); ok {
			idPrefixTerms[term] = prefix
		}
	}
	statusPlaceholders := make([]string, len(p.Status))
	argCap := len(p.Status) + len(p.Subtype) + len(p.Properties) + len(p.Scope) + searchTermArgs*len(searchTerms) + len(idPrefixTerms)
	for _, vals := range p.Properties {
		argCap += len(vals)
	}
	args := make([]any, 0, argCap)
	for i, s := range p.Status {
		statusPlaceholders[i] = "?"
		args = append(args, s)
	}

	var q strings.Builder
	q.WriteString("SELECT " + thingColumns + " FROM things_live WHERE status IN (")
	q.WriteString(strings.Join(statusPlaceholders, ", "))
	q.WriteString(")")
	if clause, cArgs := inClause("subtype", p.Subtype); clause != "" {
		q.WriteString(" AND ")
		q.WriteString(clause)
		args = append(args, cArgs...)
	}
	if p.Priority != nil {
		if pred, prArgs := p.Priority.predicate("things_live.priority"); pred != "" {
			q.WriteString(" AND ")
			q.WriteString(pred)
			args = append(args, prArgs...)
		}
	}
	for k, vals := range p.Properties {
		args = append(args, k)
		valPh := make([]string, len(vals))
		for i, v := range vals {
			valPh[i] = "?"
			args = append(args, v)
		}
		q.WriteString(" AND EXISTS (SELECT 1 FROM properties WHERE properties.thing_id = things_live.id AND properties.deleted_at IS NULL AND key = ? AND value IN (")
		q.WriteString(strings.Join(valPh, ", "))
		q.WriteString("))")
	}
	if len(p.Scope) > 0 {
		q.WriteString(" AND ")
		q.WriteString(scopeMatchSQL("things_live", len(p.Scope)))
		for _, s := range p.Scope {
			args = append(args, s)
		}
	}
	if len(searchTerms) > 0 {
		// OR across terms (recall over precision): a thing matches if any term
		// is an ASCII case-insensitive substring of its own prose, a live goal,
		// or any non-deleted comment's prose. ID-looking terms also match thing IDs by
		// prefix only. The whole block ANDs with the rest of the filter.
		// searchMatchSQL owns the per-term predicate and positional args.
		q.WriteString(" AND (")
		for i, term := range searchTerms {
			if i > 0 {
				q.WriteString(" OR ")
			}
			q.WriteString("(")
			q.WriteString(searchMatchSQL("things_live"))
			for range searchTermArgs {
				args = append(args, term)
			}
			if prefix, ok := idPrefixTerms[term]; ok {
				q.WriteString(" OR lower(things_live.id) LIKE ?")
				args = append(args, prefix+"%")
			}
			q.WriteString(")")
		}
		q.WriteString(")")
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
	if err := attachGoalsBulk(conn, things); err != nil {
		return nil, err
	}
	if err := attachFrontierBulk(conn, things); err != nil {
		return nil, err
	}
	if len(p.Frontier) > 0 {
		things = filterByFrontier(things, p.Frontier)
	}
	return things, nil
}

// filterByFrontier post-filters an already-derived thing set to those whose
// Frontier is in wanted. This selects WITHIN whatever the status prefilter
// already returned — it never widens that set, since frontier isn't part of
// the SQL query itself.
func filterByFrontier(things []Thing, wanted []Frontier) []Thing {
	out := things[:0]
	for _, t := range things {
		if slices.Contains(wanted, t.Frontier) {
			out = append(out, t)
		}
	}
	return out
}

// UpdateThing applies a partial update and returns the full thing after, plus the
// ClosureOutcome of a cancel cascade (empty for every non-cascading update).
//
// Parent-closure guard: a transition to a terminal status accounts for the
// target's open child_of descendants before it mutates anything. A transition to
// done fails if any open descendant remains — done means the work is complete, and
// open decomposition contradicts that; it is a strict completion gate. A
// transition to canceled cascades by default: it cancels the target's eligible
// open descendants (each with a generated provenance comment) and preserves
// boundary descendants shared with a parent outside the closing subtree.
func UpdateThing(conn *sqlite.Conn, thingID string, p UpdateParams) (Thing, ClosureOutcome, error) {
	var thing Thing
	var outcome ClosureOutcome
	err := WithTx(conn, func() error {
		before, err := GetThing(conn, thingID)
		if err != nil {
			return err
		}
		var updateErr error
		thing, outcome, updateErr = UpdateLoadedThing(conn, before, p)
		return updateErr
	})
	if err != nil {
		return Thing{}, ClosureOutcome{}, fmt.Errorf("update thing: %w", err)
	}
	return thing, outcome, nil
}

// UpdateLoadedThing applies p to before. The caller supplies the row that should
// be updated, so callers that need to validate a merged update can load and
// validate once, then write from the same snapshot.
func UpdateLoadedThing(conn *sqlite.Conn, before Thing, p UpdateParams) (Thing, ClosureOutcome, error) {
	thingID := before.ID
	var outcome ClosureOutcome
	if p.Title == nil && p.Body == nil && p.Status == nil && p.Subtype == nil && p.Priority == nil && p.Properties == nil && p.Goals == nil {
		return Thing{}, outcome, &EmptyUpdateError{}
	}

	// Schema validation owns enum membership, title non-emptiness, priority range,
	// reserved-property keys, and declaration/terminal-message gates. Storage keeps
	// checks that need runtime state or Go-only values.
	if p.Title != nil {
		if err := validateTitle(*p.Title); err != nil {
			return Thing{}, outcome, err
		}
	}

	for _, f := range []*ProseField{p.Body} {
		if f == nil {
			continue
		}
		if err := requireResolved(*f); err != nil {
			return Thing{}, outcome, err
		}
	}

	actor := provenance.CurrentActor()
	host := provenance.CurrentHost()
	session := provenance.CurrentSession()
	// One clock for the whole update: the thing row, any goal reconciliation, and
	// the routed comments all stamp the same nowMs.
	nowMs := time.Now().UnixMilli()
	// IfStatus guard (see UpdateParams.IfStatus). Guarding on the status value
	// here — not updated_at or data_version — gives disjoint-field semantics: a
	// concurrent edit to an unrelated field doesn't trip it.
	if p.IfStatus != nil && before.Status != *p.IfStatus {
		return Thing{}, outcome, &StatusConflictError{Expected: string(*p.IfStatus), Current: string(before.Status)}
	}

	resultSubtype := before.Subtype
	if p.Subtype != nil {
		resultSubtype = *p.Subtype
	}
	if err := validateSubtype(resultSubtype); err != nil {
		return Thing{}, outcome, err
	}
	resultStatus := before.Status
	if p.Status != nil {
		resultStatus = *p.Status
	}

	// Reconcile the goals payload BEFORE the declaration gate so the gate counts
	// the resulting live goals, not the patch's entry count — a merge entry may
	// edit or stamp a goal (count unchanged), append one, or remove one, so
	// len(*p.Goals) is not the resulting total. A nil slice leaves goals
	// untouched; an empty array is a no-op (omission never deletes). This is one
	// transaction, so a later gate/guard failure rolls the reconciliation back.
	if p.Goals != nil {
		if err := ReconcileGoals(conn, thingID, *p.Goals, nowMs, actor); err != nil {
			return Thing{}, outcome, err
		}
	}

	// Declaration gate: a thing in a post-observed status needs at least one
	// declared goal. It fires only when this patch sets the status (a move or a
	// reassertion) or changes the goal set — not on an unrelated edit (priority,
	// body, …) to an
	// already-planned row, so a legacy/synced goalless row isn't retroactively
	// blocked on every touch. The count is the live goals AFTER reconciliation.
	if StatusRequiresDeclaration(resultStatus) && (p.Status != nil || p.Goals != nil) {
		n, err := CountLiveGoals(conn, thingID)
		if err != nil {
			return Thing{}, outcome, err
		}
		if n == 0 {
			return Thing{}, outcome, goalDeclarationError(resultStatus)
		}
	}

	// Parent-closure guard: a terminal transition accounts for the target's
	// open child_of descendants before mutating anything. done is a strict
	// completion gate (open decomposition contradicts "complete"); canceled
	// cascades. The analysis is read-only and runs in-tx for a consistent
	// snapshot. cascadeTargets are the eligible open descendants the cancel
	// cascade will close after the parent update lands.
	var cascadeTargets []ClosureDescendant
	if p.Status != nil && isTerminalStatus(resultStatus) {
		closure, err := AnalyzeChildClosure(conn, thingID)
		if err != nil {
			return Thing{}, outcome, err
		}
		if resultStatus == StatusCanceled {
			cascadeTargets = closure.OpenDescendants
			outcome.PreservedBoundaryDescendants = closure.PreservedBoundaryDescendants
		} else if len(closure.OpenDescendants) > 0 {
			// done — strict completion gate, no cascade.
			return Thing{}, outcome, &OpenDescendantsError{Op: "mark done", Open: openDescendantRefs(closure.OpenDescendants)}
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
		args = append(args, p.Body.Literal())
	}
	if p.Status != nil {
		sets = append(sets, "status = ?")
		args = append(args, *p.Status)
	}
	if p.Subtype != nil {
		sets = append(sets, "subtype = ?")
		if *p.Subtype == "" {
			args = append(args, nil)
		} else {
			args = append(args, *p.Subtype)
		}
	}
	if p.Priority != nil {
		sets = append(sets, "priority = ?")
		args = append(args, *p.Priority)
	}
	sets = append(sets, "updated_at = ?", "updated_by = ?", "updated_host = ?", "updated_session = ?")
	args = append(args, nowMs, actor, host, session, thingID)
	if err := Exec(conn,
		"UPDATE things SET "+strings.Join(sets, ", ")+" WHERE id = ?",
		args...,
	); err != nil {
		return Thing{}, outcome, err
	}
	if err := SetProperties(conn, thingID, p.Properties); err != nil {
		return Thing{}, outcome, err
	}
	// Goals were already reconciled above (before the declaration gate), so the
	// gate could count the resulting set.
	// Route a status update's message to a comment homed on the thing, tagged
	// with the from→to it accompanied — the close narration now lands on the
	// read surface (`things show`) instead of changes.message. The trigger is a
	// status field carrying a non-empty message, not a changed status value:
	// re-asserting a terminal status (status=done on an already-done thing) can
	// carry fresh narration, so gating on a value change would discard it. A non-status edit's
	// message is not a transition and is not routed. The comment is homed on
	// the thing.
	if p.Status != nil && strings.TrimSpace(p.Message) != "" {
		if _, err := CreateComment(conn, CreateCommentParams{
			Body:       p.Message,
			FromStatus: before.Status,
			ToStatus:   resultStatus,
		}, []string{thingID}); err != nil {
			return Thing{}, outcome, err
		}
	}

	// Cancel the eligible open descendants the cascade covers. Each carries a
	// generated provenance comment naming the canceling ancestor: the parent
	// holds the human rationale, descendants carry resolvable provenance. The
	// direct status write mirrors the parent UPDATE above rather than recursing
	// through UpdateThing — cascadeTargets are already the eligible open subset,
	// so re-running the guard per descendant would be redundant.
	for _, d := range cascadeTargets {
		if err := Exec(conn,
			"UPDATE things SET status = ?, updated_at = ?, updated_by = ?, updated_host = ?, updated_session = ? WHERE id = ?",
			StatusCanceled, nowMs, actor, host, session, d.ID,
		); err != nil {
			return Thing{}, outcome, err
		}
		if _, err := CreateComment(conn, CreateCommentParams{
			Body:       fmt.Sprintf("Canceled because ancestor %s was canceled.", thingID),
			FromStatus: d.Status,
			ToStatus:   StatusCanceled,
		}, []string{d.ID}); err != nil {
			return Thing{}, outcome, err
		}
		canceled := d
		canceled.Status = StatusCanceled
		outcome.CascadedDescendants = append(outcome.CascadedDescendants, canceled)
	}

	// Auto-materialize addressed evidence. When this update transitions the
	// thing to done, each evidence thing it addresses whose addresser set is now
	// fully done is written done in this same transaction (addresses edge kept,
	// provenance comment homed) — so the resolution is gone on every surface, not
	// only where a caller reads frontier. Gated on a real transition
	// (before ≠ done) so re-asserting done doesn't re-close; evidence whose
	// addresser was already done (not landed by this update) stays the
	// derived-`addressed` backstop's job, not this cascade's.
	if before.Status != StatusDone && resultStatus == StatusDone {
		targets, err := addressedTargets(conn, thingID)
		if err != nil {
			return Thing{}, outcome, err
		}
		for _, tgt := range targets {
			res, err := resolveAddressedEvidence(conn, tgt, thingID, nowMs)
			if err != nil {
				return Thing{}, outcome, err
			}
			if res != nil {
				outcome.Cascaded = append(outcome.Cascaded, *res)
			}
		}
	}

	thing, err := GetThing(conn, thingID)
	return thing, outcome, err
}

// DeleteThing hard-deletes a thing by stamping a deleted_at tombstone on it and
// on every row it owns — its properties, its homed comments, and every edge
// where it is the source or the target — all in one transaction. Returns the
// pre-deletion thing plus the ClosureOutcome of a cascade (empty for a
// non-cascading delete), or NotFoundError if the thing does not exist or is
// already deleted.
//
// The owned-row tombstone is explicit because a soft-delete is an UPDATE, not a
// SQL DELETE, so the schema's ON DELETE CASCADE never fires; without the
// explicit tombstone writes the owned rows would resurrect orphaned on a peer's
// next pull.
//
// Parent-closure guard: deleting a parent no longer silently detaches its child
// work into new roots. A delete cascades by default over the exclusively-owned
// child_of subtree: it tombstones every eligible descendant inside the closing
// subtree — their own rows and incident edges too, terminal descendants included,
// since delete means the row should not exist anywhere — and preserves boundary
// descendants (a descendant still held by a live parent outside the subtree),
// removing only the deleted parent's incident edge to them and reporting them in
// the outcome.
//
// Delete is distinct from canceled. Canceled is a work decision that stays
// visible and queryable; delete means the row should not exist anywhere, so it
// is filtered from every read path. The tombstone (rather than a hard DELETE)
// is what lets the deletion win the sync merge — an absent row always loses to
// a peer that still holds the thing live.
func DeleteThing(conn *sqlite.Conn, thingID string) (Thing, ClosureOutcome, error) {
	nowMs := time.Now().UnixMilli()
	actor := provenance.CurrentActor()
	var thing Thing
	var outcome ClosureOutcome
	err := WithTx(conn, func() error {
		// Analyze the live child_of closure before any tombstone, so the cascade
		// targets are captured up front (the walk reads edges_live, which the root's
		// own tombstone below would sever). A non-existent id yields an empty
		// closure and is caught as not-found by the tombstone RETURNING below.
		closure, err := AnalyzeChildClosure(conn, thingID)
		if err != nil {
			return err
		}
		// The whole closing subtree goes: every eligible descendant, terminal ones
		// included — delete means the row should not exist anywhere.
		cascadeTargets := closure.EligibleDescendants
		outcome.PreservedBoundaryDescendants = closure.PreservedBoundaryDescendants

		// Read the pre-deletion frontier up front, before anything is tombstoned, so
		// the returned snapshot carries it uniformly with new/update. The
		// things_frontier view joins things_live/edges_live, so it must run while the
		// row and its edges are still live — after the tombstone UPDATE below it
		// would derive from a severed graph.
		snapFrontier, snapReasons, err := frontierForThing(conn, thingID)
		if err != nil {
			return err
		}

		// Tombstone the thing, detecting a live row via RETURNING — independent
		// of read-path filtering, so an already-tombstoned thing matches no row
		// and reads as not found. updated_at moves with deleted_at so the
		// deletion is the row's effective LWW timestamp (MAX of the two).
		var found bool
		if err := QueryRow(conn,
			`UPDATE things SET deleted_at = ?, deleted_by = ?, updated_at = ?, updated_by = ?
			 WHERE id = ? AND deleted_at IS NULL
			 RETURNING `+thingColumns,
			func(stmt *sqlite.Stmt) error {
				thing = scanThing(stmt)
				found = true
				return nil
			},
			nowMs, actor, nowMs, actor, thingID); err != nil {
			return err
		}
		if !found {
			return &NotFoundError{Kind: KindThing, ID: thingID}
		}
		// Load the still-live properties before they are tombstoned, so the
		// returned pre-deletion snapshot is complete (the CLI echoes it).
		// loadProperties returns only non-deleted rows, so it must run first.
		if err := loadProperties(conn, &thing); err != nil {
			return err
		}
		// Load goals onto the pre-deletion snapshot so it echoes them the way
		// hydrateThing does on read (the frontier itself was already read from the
		// view above, before any tombstone).
		if err := loadGoals(conn, &thing); err != nil {
			return err
		}
		thing.Frontier, thing.FrontierReasons = snapFrontier, snapReasons

		// Tombstone the root's owned rows (properties, comments, incident edges).
		// The root's incident-edge tombstone also removes each preserved boundary
		// descendant's child_of edge to the root, leaving that descendant live
		// under its outside parent — exactly the boundary contract.
		if err := tombstoneOwnedRows(conn, thing.ID, nowMs, actor); err != nil {
			return err
		}

		// Cascade: tombstone each eligible descendant and everything it owns. Order
		// against the root doesn't matter — all in one transaction, and each write
		// guards on deleted_at IS NULL, so an edge already tombstoned by the root is
		// a harmless no-op.
		for _, d := range cascadeTargets {
			if err := tombstoneThingRows(conn, d.ID, nowMs, actor); err != nil {
				return err
			}
			outcome.CascadedDescendants = append(outcome.CascadedDescendants, d)
		}
		return nil
	})
	if err != nil {
		return Thing{}, ClosureOutcome{}, fmt.Errorf("delete thing: %w", err)
	}
	return thing, outcome, nil
}

// tombstoneOwnedRows tombstones every row a thing owns — its properties, its
// homed comments, and every edge where it is the source or the target — in the
// caller's transaction. Shared by the root delete and each cascaded descendant
// so the owned-row cascade can't drift between them. It does not touch the thing
// row itself (the root goes through a RETURNING tombstone to capture its
// snapshot; tombstoneThingRows adds the row write for a descendant).
func tombstoneOwnedRows(conn *sqlite.Conn, thingID string, nowMs int64, actor string) error {
	if err := Exec(conn,
		`UPDATE properties SET deleted_at = ?, deleted_by = ?, updated_at = ?, updated_by = ?
		 WHERE thing_id = ? AND deleted_at IS NULL`,
		nowMs, actor, nowMs, actor, thingID); err != nil {
		return fmt.Errorf("tombstone properties: %w", err)
	}
	// The comments table carries deleted_at but no deleted_by column, so the actor
	// rides only on updated_by.
	if err := Exec(conn,
		`UPDATE comments SET deleted_at = ?, updated_at = ?, updated_by = ?
		 WHERE thing_id = ? AND deleted_at IS NULL`,
		nowMs, nowMs, actor, thingID); err != nil {
		return fmt.Errorf("tombstone comments: %w", err)
	}
	// Goals are homed children like comments; the goals table carries deleted_at
	// and updated_by but no deleted_by, so the actor rides only on updated_by.
	if err := Exec(conn,
		`UPDATE goals SET deleted_at = ?, updated_at = ?, updated_by = ?
		 WHERE thing_id = ? AND deleted_at IS NULL`,
		nowMs, nowMs, actor, thingID); err != nil {
		return fmt.Errorf("tombstone goals: %w", err)
	}
	if err := Exec(conn,
		`UPDATE edges SET deleted_at = ?, deleted_by = ?, updated_at = ?, updated_by = ?
		 WHERE (source_id = ? OR target_id = ?) AND deleted_at IS NULL`,
		nowMs, actor, nowMs, actor, thingID, thingID); err != nil {
		return fmt.Errorf("tombstone edges: %w", err)
	}
	return nil
}

// tombstoneThingRows tombstones a thing row and every row it owns, for a
// cascaded descendant of a deleting parent. The root goes through DeleteThing's
// RETURNING path instead, to capture its pre-deletion snapshot.
func tombstoneThingRows(conn *sqlite.Conn, thingID string, nowMs int64, actor string) error {
	if err := Exec(conn,
		`UPDATE things SET deleted_at = ?, deleted_by = ?, updated_at = ?, updated_by = ?
		 WHERE id = ? AND deleted_at IS NULL`,
		nowMs, actor, nowMs, actor, thingID); err != nil {
		return fmt.Errorf("tombstone thing: %w", err)
	}
	return tombstoneOwnedRows(conn, thingID, nowMs, actor)
}

// hydrateThing attaches properties, edges, and the derived frontier to
// a freshly-scanned single Thing. It is the shared enrichment tail used by
// GetThing and GetThingByPrefix so the two code paths cannot diverge.
func hydrateThing(conn *sqlite.Conn, thing Thing) (Thing, error) {
	if err := loadProperties(conn, &thing); err != nil {
		return Thing{}, err
	}
	if err := loadEdges(conn, &thing); err != nil {
		return Thing{}, err
	}
	if err := loadGoals(conn, &thing); err != nil {
		return Thing{}, err
	}
	frontier, reasons, err := frontierForThing(conn, thing.ID)
	if err != nil {
		return Thing{}, err
	}
	thing.Frontier, thing.FrontierReasons = frontier, reasons
	return thing, nil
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

func loadGoals(conn *sqlite.Conn, t *Thing) error {
	goals, err := GetGoals(conn, t.ID)
	if err != nil {
		return err
	}
	t.Goals = goals
	return nil
}

// bulkKeys builds the index and SQL-binding slices needed by the attach*Bulk
// loaders. It returns a byID pointer map (for O(1) lookup during scan), a
// slice of "?" placeholders (one per thing, for IN clauses), and a flat args
// slice of the IDs (for binding). argRepeats (must be ≥ 1) is how many times the
// id list is bound in the query — 1 for a single IN clause, 2 when a query
// references the same list twice (e.g. `source_id IN (...) OR target_id IN
// (...)`). The repeated args are filled in a single allocation. placeholders is
// always one per thing; byID and the first id block are consistent by index.
func bulkKeys(things []Thing, argRepeats int) (byID map[string]*Thing, placeholders []string, args []any) {
	n := len(things)
	byID = make(map[string]*Thing, n)
	placeholders = make([]string, n)
	args = make([]any, n*argRepeats)
	for i := range things {
		byID[things[i].ID] = &things[i]
		placeholders[i] = "?"
		for r := range argRepeats {
			args[r*n+i] = things[i].ID
		}
	}
	return
}

// attachPropertiesBulk loads properties for many things in a single query.
func attachPropertiesBulk(conn *sqlite.Conn, things []Thing) error {
	if len(things) == 0 {
		return nil
	}
	byID, placeholders, args := bulkKeys(things, 1)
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

// attachGoalsBulk loads goals (with derived state, from goals_current) for many
// things in a single query, ordered by position so each thing's Goals slice
// arrives sorted. Mirrors attachPropertiesBulk; scanGoalCurrent shares the
// projection with the per-thing GetGoals read path (thing_id is column 1).
func attachGoalsBulk(conn *sqlite.Conn, things []Thing) error {
	if len(things) == 0 {
		return nil
	}
	byID, placeholders, args := bulkKeys(things, 1)
	q := "SELECT " + goalsCurrentColumns + " FROM goals_current WHERE thing_id IN (" +
		strings.Join(placeholders, ", ") + ") ORDER BY thing_id, position, id"
	return Query(conn, q, func(stmt *sqlite.Stmt) error {
		g := scanGoalCurrent(stmt)
		if t := byID[g.ThingID]; t != nil {
			t.Goals = append(t.Goals, g)
		}
		return nil
	}, args...)
}
