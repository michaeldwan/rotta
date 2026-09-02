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
// attachFrontierBulk. FrontierReasons names the rows responsible for the
// derived value — what holds a blocked Frontier open, or which notes a
// reviewable plan still has waiting for review. It is not a blocked flag: read
// Frontier for that.
type Thing struct {
	ID    string `json:"id"`
	Title string `json:"title"`
	Body  string `json:"body"`
	// Type is the authored kind of the thing (note/task/plan) — what it
	// is. Status is where it is in its lifecycle. Both are authored; neither
	// derives from the other.
	Type            Type             `json:"type"`
	Status          Status           `json:"status"`
	Frontier        Frontier         `json:"frontier,omitempty"`
	FrontierReasons []FrontierReason `json:"frontier_reasons,omitempty"`
	// Claimed reports whether a live claim (things claim) is held on this thing
	// right now. It rides alongside Frontier rather than inside it — a claimed
	// thing still reads its true derived frontier (ready, reviewable, blocked)
	// and Claimed is layered on top. Populated everywhere Frontier is, by
	// attachFrontierBulk/frontierForThing (internal/db/frontier.go).
	Claimed bool `json:"claimed,omitempty"`
	// Stale reports whether this live thing has gone more than 14 days without
	// an update. Like Claimed, it rides alongside Frontier and doesn't affect
	// pickability. Populated everywhere Frontier is, by
	// attachFrontierBulk/frontierForThing (internal/db/frontier.go).
	Stale          bool   `json:"stale,omitempty"`
	Subtype        string `json:"subtype,omitempty"`
	CreatedAt      string `json:"created_at"`
	UpdatedAt      string `json:"updated_at"`
	CreatedBy      string `json:"created_by,omitempty"`
	UpdatedBy      string `json:"updated_by,omitempty"`
	CreatedSession string `json:"created_session,omitempty"`
	UpdatedSession string `json:"updated_session,omitempty"`
	// CreatedIdentity/UpdatedIdentity are the composite glance render of the
	// create/update identity twins — `actor · session` (no ` · session` suffix
	// for a human write, where session is empty). Derived from the columns above,
	// populated by scanThing; empty (and omitted) when the actor is unset.
	CreatedIdentity string `json:"created_identity,omitempty"`
	UpdatedIdentity string `json:"updated_identity,omitempty"`
	// Scopes are the thing's typed scope identifiers (kind:value, e.g.
	// git:github.com/acme/widgets), persisted to the things.scopes column as a
	// JSON array. Stamped at create time from the resolved project or a
	// caller-supplied set; never read from properties.
	Scopes     []string                   `json:"scopes,omitempty"`
	Tags       []string                   `json:"tags,omitempty"`
	Properties map[string]json.RawMessage `json:"properties,omitempty"`
	Edges      *EdgesByDirection          `json:"edges,omitempty"`
	// Goals are the thing's declared goals with their derived review state, read
	// from goals_current and ordered by position. Populated by hydrateThing (show,
	// tree root, mutation results), attachGoalsBulk (list), and view.Subtree (tree
	// descendants). Empty (and omitted) for a thing with no goals.
	Goals []Goal `json:"goals,omitempty"`
}

// FormatIdentity renders a per-write identity as `actor · session`. The session
// suffix is dropped for a human write. It returns "" when actor is empty so the
// caller can omit the field entirely.
func FormatIdentity(actor, session string) string {
	if actor == "" {
		return ""
	}
	if session != "" {
		return actor + " · " + session
	}
	return actor
}

type CreateParams struct {
	Title  string     `json:"title"`
	Body   ProseField `json:"body"`
	Status Status     `json:"status,omitempty"`
	// Type is the authored kind (note/task/plan). Omitted, it defaults
	// from the payload: goals present → plan, else note. An explicit
	// value always wins.
	Type    Type   `json:"type,omitempty"`
	Subtype string `json:"subtype,omitempty"`
	// Goals are the thing's declared goals, authored in this create. Type is what
	// makes the thing actionable, not the goals (things_frontier keys its
	// actionable branch on type since migration 040) — but a plan with no goals
	// reads blocked on no_goals, so declaring them is what makes it pickable.
	// Goals author in payload order (or by explicit position; see
	// orderGoalDeclarations) at contiguous positions 1..N.
	Goals []GoalDeclaration `json:"goals,omitempty"`
	// Scopes is the caller-supplied typed-scope write path onto the things.scopes
	// column. Bare values are classified by the shared classifier;
	// already-typed kind:value ids are kept.
	// When non-empty it wins over provenance: stampProvenanceScope only fills the
	// resolved project when the caller left this empty.
	Scopes     []string                   `json:"scopes,omitempty"`
	Tags       []string                   `json:"tags,omitempty"`
	Properties map[string]json.RawMessage `json:"properties,omitempty"`
	// Message is required by the schema when Status is terminal. It is not stored
	// on the thing; terminal creates route it to a status-transition comment, the
	// same as UpdateThing.
	Message string `json:"message,omitempty"`
}

// JSONSchemaExtend applies the property-level constraints reflection alone
// can't express (ApplyCreateConstraints) and the create-path gate
// (CreatePathGates): title is the only required field — a message is required
// only when status is terminal.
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
	Title  *string     `json:"title,omitempty"`
	Body   *ProseField `json:"body,omitempty"`
	Status *Status     `json:"status,omitempty"`
	// Type retypes the thing when named. nil leaves it alone — an update never
	// re-derives type from what else the payload carries, so adding goals to a
	// row does not silently promote it.
	Type    *Type   `json:"type,omitempty"`
	Subtype *string `json:"subtype,omitempty"`
	// Goals, when non-nil, is a merge payload reconciled entry-by-entry into the
	// thing's live goals (ReconcileGoals): match by id to edit/remove/stamp,
	// no id to append. Goals it doesn't name keep their identity, rank, stamps,
	// and approval — omission never deletes. A nil slice leaves goals untouched;
	// an empty array is a no-op. A pointer so absent (leave) stays distinct from
	// `[]` (an explicit, if empty, merge) through decode and the schema re-marshal.
	Goals *[]GoalDeclaration `json:"goals,omitempty"`
	// Comments, when non-nil, is a remove-only merge payload reconciled against
	// the thing's live comments (ReconcileComments). A nil slice leaves comments
	// untouched; an empty array is a no-op.
	Comments   *[]CommentDeclaration      `json:"comments,omitempty"`
	Tags       *[]string                  `json:"tags,omitempty"`
	Properties map[string]json.RawMessage `json:"properties,omitempty"`
	// ReparentNotesTo, when named, sweeps this row's open note descendants onto
	// the named plan before the rest of the update lands — the whole behavior is
	// ReparentNotes (internal/db/reparent.go). It is a pointer for the same
	// reason the others are, but nil is the only "leave alone" value: it is not
	// one of allowNullClears' fields, so the published schema types it plain
	// string and an explicit null is refused at the wire — a run with no valid
	// destination has to reach a human rather than quietly orphan the notes.
	ReparentNotesTo *string `json:"reparent_notes_to,omitempty"`
	// ReparentTo, when named, replaces every one of this row's own live
	// child_of parents with the named one — a single-row move, the whole
	// behavior is reparentTo (internal/db/reparent.go). Unlike
	// ReparentNotesTo, this is one of allowNullClears' fields: an explicit
	// top-level null is accepted at the wire and NormalizeUpdateNulls turns it
	// into the empty-string sentinel this field treats as "unparent", leaving
	// the row parentless (the inbox, for a note) — a pointer so absent (leave
	// alone) stays distinct from that sentinel through decode and the schema
	// re-marshal. Runs before the type invariants are checked against final
	// state, so a retype-plus-reparent in the same payload is judged on where
	// the row ends up, not an invalid intermediate.
	ReparentTo *string `json:"reparent_to,omitempty"`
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
	Status []Status `json:"status"`
	// Type is an any-of match on the authored type column, like Status. Empty
	// means no type predicate.
	Type []Type `json:"type,omitempty"`
	// Unparented restricts the result to things with no live child_of parent —
	// the forest roots, the same predicate ListRootThings uses. Composed with
	// Type it is the inbox query: unparented notes.
	Unparented bool `json:"unparented,omitempty"`
	// Stale keeps only live things untouched for more than staleAfter. False
	// means no constraint; this is intentionally a true-only filter like
	// Unparented, not an "only fresh" selector.
	Stale      bool                `json:"stale,omitempty"`
	Subtype    []string            `json:"subtype,omitempty"`
	Properties map[string][]string `json:"properties,omitempty"`
	Tags       []string            `json:"tags,omitempty"`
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

const thingColumns = "id, title, body, status, type, subtype, created_at, updated_at, updated_by, created_by, created_session, updated_session, scopes, tags"

// thingColumnsT is thingColumns with `t.` alias prefixes for queries that JOIN
// things as `t`. Keep in lockstep with thingColumns and scanThing.
const thingColumnsT = "t.id, t.title, t.body, t.status, t.type, t.subtype, t.created_at, t.updated_at, t.updated_by, t.created_by, t.created_session, t.updated_session, t.scopes, t.tags"

// ColumnKeys returns the names of the things columns, derived from thingColumns
// so it can't drift. A properties-bag key matching one of these would silently
// shadow the real column, so the input schema (constrainPropertiesBag in
// internal/db/schema_extend.go) rejects them.
func ColumnKeys() []string { return strings.Split(thingColumns, ", ") }

func scanThing(stmt *sqlite.Stmt) Thing {
	subtype := ""
	if stmt.ColumnType(5) != sqlite.TypeNull {
		subtype = stmt.ColumnText(5)
	}
	t := Thing{
		ID:             stmt.ColumnText(0),
		Title:          stmt.ColumnText(1),
		Body:           stmt.ColumnText(2),
		Status:         Status(stmt.ColumnText(3)),
		Type:           Type(stmt.ColumnText(4)),
		Subtype:        subtype,
		CreatedAt:      FormatMS(stmt.ColumnInt64(6)),
		UpdatedAt:      FormatMS(stmt.ColumnInt64(7)),
		UpdatedBy:      stmt.ColumnText(8),
		CreatedBy:      stmt.ColumnText(9),
		CreatedSession: stmt.ColumnText(10),
		UpdatedSession: stmt.ColumnText(11),
	}
	t.CreatedIdentity = FormatIdentity(t.CreatedBy, t.CreatedSession)
	t.UpdatedIdentity = FormatIdentity(t.UpdatedBy, t.UpdatedSession)
	// scopes is a NOT NULL JSON array (DEFAULT '[]') of typed ids, only ever
	// written via jsonutil.Marshal of normalizeScopes' output. An empty array scans
	// to a nil slice, so the omitempty field drops out of the JSON render. A
	// non-empty value that fails to parse means the column invariant is already
	// broken (corruption, or a write that bypassed createThing); silently
	// degrading to nil would drop the thing out of every scope filter, so fail
	// loudly instead — scanThing has no error return, and a corrupt column is
	// not recoverable here.
	if raw := stmt.ColumnText(12); raw != "" {
		if err := json.Unmarshal([]byte(raw), &t.Scopes); err != nil {
			panic(fmt.Sprintf("scanThing: malformed things.scopes for %s: %v", t.ID, err))
		}
	}
	if raw := stmt.ColumnText(13); raw != "" {
		if err := json.Unmarshal([]byte(raw), &t.Tags); err != nil {
			panic(fmt.Sprintf("scanThing: malformed things.tags for %s: %v", t.ID, err))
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
// CreateComment), never typed into `new`. Status defaults to "open".
func CreateThing(conn *sqlite.Conn, p CreateParams) (Thing, error) {
	return createThing(conn, p)
}

// createThing is the shared insert worker. Schema validation owns required
// fields, reserved-property keys, and the terminal-message
// gate. Storage keeps the checks that need runtime state or Go-only values:
// the title control-character scan, subtype validation, and the
// prose-resolved-by-storage-time invariant.
//
// Type membership is checked here as well as in the schema, unlike status:
// the type column is NOT NULL with no SQL default, so a caller reaching this
// function directly writes whatever it hands over and an unauthored type is a
// value no read path can interpret. status has both, and degrades instead.
func createThing(conn *sqlite.Conn, p CreateParams) (Thing, error) {
	if err := validateTitle(p.Title); err != nil {
		return Thing{}, err
	}
	if err := validateSubtype(p.Subtype); err != nil {
		return Thing{}, err
	}

	// Status defaults to open (captured, no commitment).
	status := p.Status
	if status == "" {
		status = StatusOpen
	}
	// Declaring goals IS planning starting, so a create carrying goals defaults
	// to plan and a goalless one to note. This is the only place the tool
	// picks a type, and only when the author didn't.
	thingType := p.Type
	if thingType == "" {
		if len(p.Goals) > 0 {
			thingType = TypePlan
		} else {
			thingType = TypeNote
		}
	}
	if err := validateType(thingType); err != nil {
		return Thing{}, err
	}
	if err := requireResolved(p.Body); err != nil {
		return Thing{}, err
	}
	// Normalize the caller-supplied scopes onto the column: already-typed
	// kind:value ids are kept, bare values classified by the shared classifier.
	// No provenance fallback here — stampProvenanceScope owns filling the
	// resolved project when the caller supplied nothing.
	scopes, err := normalizeScopes(p.Scopes)
	if err != nil {
		return Thing{}, err
	}
	scopesJSON, err := jsonutil.Marshal(scopes)
	if err != nil {
		return Thing{}, err
	}
	tags, err := NormalizeTags(p.Tags)
	if err != nil {
		return Thing{}, err
	}
	tagsJSON, err := jsonutil.Marshal(tags)
	if err != nil {
		return Thing{}, err
	}

	nowMs := time.Now().UnixMilli()
	actor := provenance.CurrentActor()
	session := provenance.CurrentSession()
	thing := Thing{
		ID:             id.New(),
		Title:          p.Title,
		Body:           p.Body.Literal(),
		Status:         status,
		Type:           thingType,
		CreatedAt:      FormatMS(nowMs),
		UpdatedAt:      FormatMS(nowMs),
		CreatedBy:      actor,
		UpdatedBy:      actor,
		CreatedSession: session,
		UpdatedSession: session,
	}
	thing.CreatedIdentity = FormatIdentity(actor, session)
	thing.UpdatedIdentity = thing.CreatedIdentity

	thing.Subtype = p.Subtype
	thing.Scopes = scopes
	thing.Tags = tags
	var subtypeArg any
	if p.Subtype != "" {
		subtypeArg = p.Subtype
	}
	err = WithTx(conn, func() error {
		if err := Exec(conn,
			"INSERT INTO things (id, title, body, status, type, subtype, created_at, updated_at, updated_by, created_by, created_session, updated_session, scopes, tags) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
			thing.ID, thing.Title, thing.Body, thing.Status, thing.Type, subtypeArg, nowMs, nowMs, actor, actor, session, session, string(scopesJSON), string(tagsJSON),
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
		// A new task has no parent yet — the link that gives it one is a later
		// op in the same apply — so invariant 2 is in play from the moment the
		// row exists. Invariant 1 registers inside AuthorGoals above.
		return registerTaskParentCheck(conn, thing.ID)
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
	// created thing has no incoming edges, so the view reduces to its own type,
	// status and goals: a note mirrors its status; a plan with no goals
	// reads blocked on no_goals; a plan created WITH goals has only
	// just-declared ones, so it reads blocked on goal_unapproved, not ready. A
	// task can't be created unparented, so its ancestor gate is decided by the
	// link that lands in the same transaction.
	frontier, reasons, claimed, stale, err := frontierForThing(conn, thing.ID)
	if err != nil {
		return Thing{}, err
	}
	thing.Frontier, thing.FrontierReasons, thing.Claimed, thing.Stale = frontier, reasons, claimed, stale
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
	for _, t := range p.Type {
		if err := validateType(t); err != nil {
			return nil, err
		}
	}
	for _, f := range p.Frontier {
		if err := validateFrontier(f); err != nil {
			return nil, err
		}
	}
	if len(p.Tags) > 0 {
		tags, err := NormalizeTags(p.Tags)
		if err != nil {
			return nil, err
		}
		p.Tags = tags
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
	argCap := len(p.Status) + len(p.Type) + len(p.Subtype) + len(p.Properties) + len(p.Tags) + len(p.Scope) + searchTermArgs*len(searchTerms) + len(idPrefixTerms)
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
	if clause, cArgs := inClause("type", p.Type); clause != "" {
		q.WriteString(" AND ")
		q.WriteString(clause)
		args = append(args, cArgs...)
	}
	if clause, cArgs := inClause("subtype", p.Subtype); clause != "" {
		q.WriteString(" AND ")
		q.WriteString(clause)
		args = append(args, cArgs...)
	}
	if p.Unparented {
		q.WriteString(" AND ")
		q.WriteString(noLiveParentSQL("things_live"))
	}
	for _, tag := range p.Tags {
		q.WriteString(" AND EXISTS (SELECT 1 FROM json_each(things_live.tags) WHERE value = ?)")
		args = append(args, tag)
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
	if err := attachThingListDetails(conn, things); err != nil {
		return nil, err
	}
	if len(p.Frontier) > 0 {
		things = filterByFrontier(things, p.Frontier)
	}
	if p.Stale {
		things = filterStale(things)
	}
	return things, nil
}

// ListRecentThings returns up to limit things across all statuses, newest update
// first with ID as the stable tie-breaker. A non-empty scopes list restricts
// results to the forest beneath roots carrying one of those scopes.
func ListRecentThings(conn *sqlite.Conn, scopes []string, limit int) ([]Thing, error) {
	if limit <= 0 {
		return []Thing{}, nil
	}

	query := "SELECT " + thingColumns + " FROM things_live"
	args := make([]any, 0, len(scopes)+1)
	if len(scopes) > 0 {
		closureSQL, closureArgs := forestClosureSQL(scopes)
		query = "WITH RECURSIVE " + closureSQL + " " + query + " WHERE id IN (SELECT id FROM visible)"
		args = append(args, closureArgs...)
	}
	query += " ORDER BY updated_at DESC, id ASC LIMIT ?"
	args = append(args, limit)

	things := []Thing{}
	if err := Query(conn, query, func(stmt *sqlite.Stmt) error {
		things = append(things, scanThing(stmt))
		return nil
	}, args...); err != nil {
		return nil, fmt.Errorf("list recent things: %w", err)
	}
	if err := attachThingListDetails(conn, things); err != nil {
		return nil, err
	}
	return things, nil
}

func attachThingListDetails(conn *sqlite.Conn, things []Thing) error {
	if err := attachPropertiesBulk(conn, things); err != nil {
		return err
	}
	if err := attachGoalsBulk(conn, things); err != nil {
		return err
	}
	return attachFrontierBulk(conn, things)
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

func filterStale(things []Thing) []Thing {
	out := things[:0]
	for _, t := range things {
		if t.Stale {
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
	if p.Title == nil && p.Body == nil && p.Status == nil && p.Type == nil && p.Subtype == nil && p.Tags == nil && p.Properties == nil && p.Goals == nil && p.Comments == nil && p.ReparentNotesTo == nil && p.ReparentTo == nil {
		return Thing{}, outcome, &EmptyUpdateError{}
	}

	// Schema validation owns enum membership, title non-emptiness,
	// reserved-property keys, and the terminal-message gate. Storage keeps
	// checks that need runtime state or Go-only values — plus type membership,
	// for the reason createThing's doc comment gives: the column is NOT NULL
	// with no SQL default, so a bad value corrupts rather than degrades.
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
	session := provenance.CurrentSession()
	// The thing row and goal reconciliation share one clock. Comment removals
	// stamp provenance in DeleteComment, their db-layer deletion entry point.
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
	// Type changes only when the payload names it: retyping is an authored
	// write, never a consequence of what else the update carries.
	if p.Type != nil {
		if err := validateType(*p.Type); err != nil {
			return Thing{}, outcome, err
		}
	}
	resultStatus := before.Status
	if p.Status != nil {
		resultStatus = *p.Status
	}
	// resultType is the type this write lands on, not the type the row started
	// as — the goal gate below reads it, so a same-payload retype (promote to
	// plan while declaring and achieving a goal, or demote off plan) is judged
	// by where the request ends up, the same one-transaction final-state rule
	// the two type invariants already follow.
	resultType := before.Type
	if p.Type != nil {
		resultType = *p.Type
	}

	// Reconcile the goals payload before the row update — a merge entry may
	// edit or stamp a goal, append one, or remove one. A nil slice leaves goals
	// untouched; an empty array is a no-op (omission never deletes). This is one
	// transaction, so a later guard failure rolls the reconciliation back.
	if p.Goals != nil {
		if err := ReconcileGoals(conn, thingID, *p.Goals, nowMs, actor); err != nil {
			return Thing{}, outcome, err
		}
	}
	if p.Comments != nil {
		if err := ReconcileComments(conn, thingID, *p.Comments); err != nil {
			return Thing{}, outcome, err
		}
	}

	// Sweep the row's open note descendants onto the named plan before the gate
	// below counts them. One transaction: reparent, then the gate decides the
	// close, and a refused close rolls the moves back with everything else.
	if p.ReparentNotesTo != nil {
		moved, err := reparentNotes(conn, thingID, *p.ReparentNotesTo)
		if err != nil {
			return Thing{}, outcome, err
		}
		outcome.ReparentedNotes = moved
	}

	// Replace this row's own live child_of parents with the named one (or with
	// none, unparenting it) before the closure/invariant checks below read final
	// state — a retype-plus-reparent in the same payload is judged on where the
	// row ends up, not an invalid intermediate. This moves the row's own
	// upward edges, never a descendant's, so it doesn't change what the
	// parent-closure guard below sees.
	if p.ReparentTo != nil {
		removed, err := reparentTo(conn, thingID, p.ReparentTo)
		if err != nil {
			return Thing{}, outcome, err
		}
		outcome.RemovedParents = removed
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
		if err := registerBoundaryChecks(conn, closure.PreservedBoundaryDescendants); err != nil {
			return Thing{}, outcome, err
		}
		if resultStatus == StatusCanceled {
			// excludeNotes: canceling a parent never disposes of an open note under
			// it, whatever type is closing — see excludeNotes' doc comment.
			cascadeTargets = excludeNotes(closure.OpenDescendants)
			outcome.PreservedBoundaryDescendants = closure.PreservedBoundaryDescendants
		} else {
			// done — strict completion gate, no cascade. Gates on every open
			// descendant reachable by child_of, not just the ones the closing
			// subtree would own: a descendant shared with a live parent outside
			// the subtree is still open work under this root, so it blocks done
			// the same as one with no outside parent at all. A closing task is the
			// one exception (see excludeNotes): it closes on the implementer's own
			// judgment, so an open note under it does not block done — it stays
			// open and still counts against whichever ancestor plan reaches
			// delivery review. A closing plan still gates on every open
			// descendant, notes included.
			open := closure.AllOpenDescendants
			if resultType == TypeTask {
				open = excludeNotes(open)
			}
			if len(open) > 0 {
				return Thing{}, outcome, &OpenDescendantsError{Op: "mark done", Open: openDescendantRefs(open)}
			}
		}
	}

	// Goal gate: plan only. A plan's done means finished, and there is nothing
	// to consider finished without a goal that says what finishing meant, so
	// done requires at least one goal, every one achieved. There is no second
	// freshness test: goals_current reads a goal achieved only while the stamp
	// still covers its current text. A note or a task closes done on the
	// executor's judgment — that is what delegated/uncommitted means — so neither
	// carries a goal requirement; the terminal-message gate (schema layer) still
	// applies to both. canceled carries no goal requirement for any type; it is
	// the universal exit and applies to anything, including goalless things.
	// Reads goals post-reconciliation (above), so a goal declared or stamped
	// achieved in this same update counts. No migration retrofits existing
	// goalless-done rows — this only gates the transition, so a goalless thing
	// that is already done can still be re-asserted done (e.g. to carry
	// narration) without tripping the gate. Goal reconciliation can reopen a done
	// plan when it records an unmet check, so read the in-transaction status before
	// treating a same-payload status=done as a harmless re-assertion.
	transitioningToDone := before.Status != StatusDone
	if !transitioningToDone && p.Goals != nil {
		// Goal reconciliation may have reopened the done plan after an unmet stamp.
		var storedStatus Status
		if err := QueryRow(conn,
			"SELECT status FROM things_live WHERE id = ?",
			func(stmt *sqlite.Stmt) error {
				storedStatus = Status(stmt.ColumnText(0))
				return nil
			},
			thingID,
		); err != nil {
			return Thing{}, outcome, fmt.Errorf("read status after goal update: %w", err)
		}
		transitioningToDone = storedStatus != StatusDone
	}
	if p.Status != nil && resultStatus == StatusDone && transitioningToDone && resultType == TypePlan {
		goals, err := GetGoals(conn, thingID)
		if err != nil {
			return Thing{}, outcome, err
		}
		var unachieved []UnachievedGoalRef
		for _, g := range goals {
			if g.State != string(VerdictAchieved) {
				unachieved = append(unachieved, UnachievedGoalRef{ID: g.ID, Outcome: g.Outcome, State: g.State})
			}
		}
		if len(goals) == 0 || len(unachieved) > 0 {
			return Thing{}, outcome, &UnachievedGoalsError{ThingID: thingID, Unachieved: unachieved}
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
	if p.Tags != nil {
		tags, err := NormalizeTags(*p.Tags)
		if err != nil {
			return Thing{}, outcome, err
		}
		tagsJSON, err := jsonutil.Marshal(tags)
		if err != nil {
			return Thing{}, outcome, err
		}
		sets = append(sets, "tags = ?")
		args = append(args, string(tagsJSON))
	}
	sets = append(sets, "updated_at = ?", "updated_by = ?", "updated_session = ?")
	args = append(args, nowMs, actor, session, thingID)
	if err := Exec(conn,
		"UPDATE things SET "+strings.Join(sets, ", ")+" WHERE id = ?",
		args...,
	); err != nil {
		return Thing{}, outcome, err
	}
	if err := SetProperties(conn, thingID, p.Properties); err != nil {
		return Thing{}, outcome, err
	}

	// Register the type invariants this patch put in play, checked against final
	// state at the end of the transaction. Only the fields that can move a row
	// across an invariant register anything, which is what keeps stored history
	// out of it: a title or body edit to a row that already violates an
	// invariant registers nothing and lands. A goals patch registers invariant 1
	// inside ReconcileGoals above.
	if p.Type != nil {
		if err := registerGoalTypeCheck(conn, thingID); err != nil {
			return Thing{}, outcome, err
		}
	}
	// The status arm gates on the value actually moving: invariant 2 reads only
	// live-vs-terminal, so re-asserting a status to attach narration changes
	// nothing it can see, and registering there would revalidate a stored row
	// this write did not move.
	if p.Type != nil || (p.Status != nil && *p.Status != before.Status) {
		if err := registerTaskParentCheck(conn, thingID); err != nil {
			return Thing{}, outcome, err
		}
	}
	if p.Type != nil {
		if err := registerChildTaskParentChecks(conn, thingID); err != nil {
			return Thing{}, outcome, err
		}
	}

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

	// A claim never outlives the work: a terminal transition drops the thing's
	// claim in this same transaction. Otherwise a closed thing keeps reading
	// claimed, and reopening it resurrects a lease from a session that is long
	// gone — which then fails admission naming a holder that no longer exists.
	// Gated on the resulting status, not on a change, so re-asserting done on a
	// row someone has since claimed still clears it.
	if p.Status != nil && isTerminalStatus(resultStatus) {
		if err := ClearClaim(conn, thingID); err != nil {
			return Thing{}, outcome, err
		}
	}

	// Cancel the eligible open descendants the cascade covers. Each carries a
	// generated provenance comment naming the canceling ancestor: the parent
	// holds the human rationale, descendants carry resolvable provenance. The
	// direct close mirrors the parent UPDATE above rather than recursing
	// through UpdateThing — cascadeTargets are already the eligible open subset,
	// so re-running the guard per descendant would be redundant.
	for _, d := range cascadeTargets {
		if err := closeThingRow(conn, d.ID, closeParams{
			From:      d.Status,
			To:        StatusCanceled,
			Narration: fmt.Sprintf("Canceled because ancestor %s was canceled.", thingID),
			NowMs:     nowMs,
			Actor:     actor,
			Session:   session,
		}); err != nil {
			return Thing{}, outcome, err
		}
		canceled := d
		canceled.Status = StatusCanceled
		outcome.CascadedDescendants = append(outcome.CascadedDescendants, canceled)
	}

	thing, err := GetThing(conn, thingID)
	return thing, outcome, err
}

// closeParams carries what closeThingRow stamps. A struct rather than a
// positional list because From/To and Actor/Session are same-typed adjacent
// pairs: transposed, they compile clean and write a backwards transition or
// swapped provenance.
type closeParams struct {
	From      Status
	To        Status
	Narration string
	NowMs     int64
	Actor     string
	Session   string
}

// closeThingRow writes thingID's terminal status, homes the comment narrating
// the transition, and drops any claim on it — the three writes that together
// take a thing out of play. Its one caller is the cancel cascade above, which
// closes a thing without recursing through UpdateThing; it establishes its own
// eligibility first, so this performs no guard of its own.
//
// It is deliberately the ONLY such caller. This bypasses UpdateLoadedThing's
// gates, so every use of it is a status written on a thing nobody asked to
// operate on. The cancel cascade earns that: canceling an ancestor is an
// explicit instruction to take the subtree out of play, and it writes `canceled`
// — never `done`, which would assert an outcome was verified. The
// addressed-evidence auto-close used to call this too, and that is exactly why
// it is gone (migration 036): it inferred `done` from an edge.
//
// The claim drop lives here so that a path closing a thing cannot write the
// status and the comment but leave the claim behind — a closed thing reporting a
// live holder, and a reopened one resurrecting a dead lease.
//
// Runs in the caller's transaction: the writes commit or roll back with the
// update that triggered them.
func closeThingRow(conn *sqlite.Conn, thingID string, p closeParams) error {
	if err := Exec(conn,
		"UPDATE things SET status = ?, updated_at = ?, updated_by = ?, updated_session = ? WHERE id = ?",
		p.To, p.NowMs, p.Actor, p.Session, thingID,
	); err != nil {
		return err
	}
	if _, err := CreateComment(conn, CreateCommentParams{
		Body:       p.Narration,
		FromStatus: p.From,
		ToStatus:   p.To,
	}, []string{thingID}); err != nil {
		return err
	}
	return ClearClaim(conn, thingID)
}

// DeleteThing logically deletes a thing by stamping deleted_at on it and
// on every row it owns — its properties, its homed comments, and every edge
// where it is the source or the target — all in one transaction. Returns the
// pre-deletion thing plus the ClosureOutcome of a cascade (empty for a
// non-cascading delete), or NotFoundError if the thing does not exist or is
// already deleted.
//
// The owned-row tombstones are explicit because a soft delete is an UPDATE, not
// a SQL DELETE, so the schema's ON DELETE CASCADE never fires.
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
// is filtered from every read path while retaining deletion metadata.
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
		if err := registerBoundaryChecks(conn, closure.PreservedBoundaryDescendants); err != nil {
			return err
		}

		// Read the pre-deletion frontier up front, before anything is tombstoned, so
		// the returned snapshot carries it uniformly with new/update. The
		// things_frontier view joins things_live/edges_live, so it must run while the
		// row and its edges are still live — after the tombstone UPDATE below it
		// would derive from a severed graph.
		snapFrontier, snapReasons, snapClaimed, snapStale, err := frontierForThing(conn, thingID)
		if err != nil {
			return err
		}

		// Tombstone the thing, detecting a live row via RETURNING — independent
		// of read-path filtering, so an already-tombstoned thing matches no row
		// and reads as not found. updated_at moves with deleted_at so the
		// deletion is also the row's latest update.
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
		thing.Frontier, thing.FrontierReasons, thing.Claimed, thing.Stale = snapFrontier, snapReasons, snapClaimed, snapStale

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
	// Claims hard-delete: they carry no deleted_at, and the claims FK cascade
	// fires only on a hard DELETE of the thing, never on this soft-delete UPDATE.
	// Clear it explicitly so a deleted thing leaves no dangling claim behind.
	if err := ClearClaim(conn, thingID); err != nil {
		return err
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
	frontier, reasons, claimed, stale, err := frontierForThing(conn, thing.ID)
	if err != nil {
		return Thing{}, err
	}
	thing.Frontier, thing.FrontierReasons, thing.Claimed, thing.Stale = frontier, reasons, claimed, stale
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
