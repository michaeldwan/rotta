package web

import (
	"cmp"
	"encoding/json"
	"errors"
	"net/http"
	"slices"
	"strings"

	"github.com/michaeldwan/things/internal/db"
	"github.com/michaeldwan/things/internal/devhelpers"
	"github.com/michaeldwan/things/internal/jsonutil"
	"github.com/michaeldwan/things/internal/schema"
	"github.com/michaeldwan/things/internal/thingserr"
	"github.com/michaeldwan/things/internal/view"
	"zombiezen.com/go/sqlite"
)

// handleThingScope resolves the scope the canonical /thing/<id> entry redirects
// into. A thing can belong to several scopes; the front-end can't decide which
// to land in (it doesn't know the server's launch cwd), so the choice is made
// here, server-side: resolveThingScope prefers a scope the thing shares with the
// server's cwd, else a deterministic primary. The response carries the chosen
// scope, which the client turns into /scope/<scope>/thing/<id>.
func (s *Server) handleThingScope(w http.ResponseWriter, r *http.Request) {
	conn, err := s.database.Conn(r.Context())
	if err != nil {
		writeError(w, err)
		return
	}
	defer s.database.Put(conn)

	thing, err := db.GetThing(conn, r.PathValue("id"))
	if err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"scope": resolveThingScope(thing.Scopes, s.cwdScopes),
	})
}

// resolveThingScope picks which of a thing's scopes the canonical /thing/<id>
// entry redirects into. The preference order is: a scope the thing shares with
// the server's launch cwd (cwdScopes, in cwd order), else the lexicographically
// smallest of the thing's scopes — a deterministic primary so the redirect is
// stable across requests. A scopeless thing resolves to "" (the caller falls
// back to the all-scopes view).
func resolveThingScope(thingScopes, cwdScopes []string) string {
	if len(thingScopes) == 0 {
		return ""
	}
	for _, c := range cwdScopes {
		if slices.Contains(thingScopes, c) {
			return c
		}
	}
	// Deterministic primary: the lexicographically smallest scope, so the redirect
	// is stable across requests regardless of the stored array order.
	return slices.Min(thingScopes)
}

func (s *Server) handleForest(w http.ResponseWriter, r *http.Request) {
	conn, err := s.database.Conn(r.Context())
	if err != nil {
		writeError(w, err)
		return
	}
	defer s.database.Put(conn)

	// scope is the project filter: a single scope id, or empty/"all" for the
	// whole forest. Mirrors the UI's scope selector (all + one project at a time).
	var scopes []string
	if scope := r.URL.Query().Get("scope"); scope != "" && scope != "all" {
		scopes = []string{scope}
	}

	// view.Forest is the shared assembly (roots + child_of subtrees, frontier
	// derived, N/M-done rollup folded); the UI renders from it directly.
	forest, err := view.Forest(conn, scopes)
	if err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, forest)
}

const searchResultLimit = 50

type searchResponse struct {
	Items   []db.Thing `json:"items"`
	HasMore bool       `json:"has_more"`
}

func (s *Server) handleSearch(w http.ResponseWriter, r *http.Request) {
	conn, err := s.database.Conn(r.Context())
	if err != nil {
		writeError(w, err)
		return
	}
	defer s.database.Put(conn)

	q := strings.ToLower(strings.TrimSpace(r.URL.Query().Get("q")))
	var scopes []string
	if scope := r.URL.Query().Get("scope"); scope != "" && scope != "all" {
		scopes = []string{scope}
	}
	var visibleIDs map[string]bool
	if len(scopes) > 0 && q != "" {
		ids, listErr := db.ListForestThingIDs(conn, scopes)
		if listErr != nil {
			writeError(w, listErr)
			return
		}
		visibleIDs = idSet(ids)
	}

	var things []db.Thing
	if q == "" {
		things, err = db.ListRecentThings(conn, scopes, searchResultLimit+1)
	} else if len(scopes) > 0 && len(visibleIDs) == 0 {
		things = []db.Thing{}
	} else {
		// Every endpoint match survives ListThings' candidate prefilter: title
		// matches hit its prose search, and valid ID prefixes hit its ID search.
		// matchSearchResults removes the prefilter's broader matches below.
		things, err = db.ListThings(conn, db.ListParams{Status: db.AllStatuses(), Search: q})
		if err == nil {
			if len(scopes) > 0 {
				things = filterThingsByID(things, visibleIDs)
			}
			things = matchSearchResults(things, q)
			sortSearchResults(things, q)
		}
	}
	if err != nil {
		writeError(w, err)
		return
	}

	response := searchResponse{
		Items:   []db.Thing{},
		HasMore: len(things) > searchResultLimit,
	}
	if len(things) > 0 {
		response.Items = things[:min(len(things), searchResultLimit)]
	}
	writeJSON(w, http.StatusOK, response)
}

func matchSearchResults(things []db.Thing, q string) []db.Thing {
	terms := strings.Fields(q)
	out := things[:0]
	for _, thing := range things {
		if _, matches := searchRank(thing, q, terms); matches {
			out = append(out, thing)
		}
	}
	return out
}

func sortSearchResults(things []db.Thing, q string) {
	terms := strings.Fields(q)
	ranks := make(map[string]int, len(things))
	for _, thing := range things {
		ranks[thing.ID], _ = searchRank(thing, q, terms)
	}
	slices.SortFunc(things, func(a, b db.Thing) int {
		return cmp.Or(
			cmp.Compare(ranks[a.ID], ranks[b.ID]),
			cmp.Compare(terminalOrder(a.Status), terminalOrder(b.Status)),
			cmp.Compare(b.UpdatedAt, a.UpdatedAt),
			cmp.Compare(a.ID, b.ID),
		)
	})
}

func searchRank(t db.Thing, q string, terms []string) (int, bool) {
	id := strings.ToLower(t.ID)
	if id == q {
		return 0, true
	}
	title := strings.ToLower(t.Title)
	if title == q {
		return 1, true
	}
	if prefix, ok := db.IDSearchPrefix(q); ok && strings.HasPrefix(id, prefix) {
		return 2, true
	}
	if strings.Contains(title, q) {
		return 3, true
	}
	if containsAllTerms(title, terms) {
		return 4, true
	}
	return 0, false
}

func terminalOrder(status db.Status) int {
	switch status {
	case db.StatusDone, db.StatusCanceled:
		return 1
	default:
		return 0
	}
}

func containsAllTerms(s string, terms []string) bool {
	if len(terms) == 0 {
		return false
	}
	for _, term := range terms {
		if !strings.Contains(s, term) {
			return false
		}
	}
	return true
}

func idSet(ids []string) map[string]bool {
	set := make(map[string]bool, len(ids))
	for _, id := range ids {
		set[id] = true
	}
	return set
}

func filterThingsByID(things []db.Thing, ids map[string]bool) []db.Thing {
	out := things[:0]
	for _, thing := range things {
		if ids[thing.ID] {
			out = append(out, thing)
		}
	}
	return out
}

func (s *Server) handleThing(w http.ResponseWriter, r *http.Request) {
	conn, err := s.database.Conn(r.Context())
	if err != nil {
		writeError(w, err)
		return
	}
	defer s.database.Put(conn)

	thing, err := db.GetThing(conn, r.PathValue("id"))
	if err != nil {
		writeError(w, err)
		return
	}
	// Compose the full detail (own comments, inherited context, grouped resolved
	// edges, siblings) from the shared view.Compose — the same shape `things show`
	// emits — so the detail pane gets more than the bare row.
	detail, err := view.Compose(conn, &thing)
	if err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, detail)
}

// asOwner runs fn with the writes on conn recorded as the configured owner: a
// dashboard write is made by the person at the browser, and locally that is
// the owner, not whatever environment started the server. With no owner
// configured the process's identity stands.
func (s *Server) asOwner(conn *sqlite.Conn, fn func() error) error {
	if s.projects.Owner == "" {
		return fn()
	}
	return db.WithIdentity(conn, db.Identity{Actor: s.projects.Owner}, fn)
}

// statusWriteRequest is the body of POST /api/things/{id}/status. From is the
// status the client observed (the compare-and-swap guard); Status is the target.
// Message routes to a comment homed on the thing and is required for terminal
// targets (done/canceled).
type statusWriteRequest struct {
	Status  string `json:"status"`
	From    string `json:"from"`
	Message string `json:"message"`
}

func (s *Server) handleStatusWrite(w http.ResponseWriter, r *http.Request) {
	var req statusWriteRequest
	// Cap the body: a status write is a few short fields, so 64 KiB is generous.
	// Without this the JSON decoder streams an arbitrarily large body into memory.
	r.Body = http.MaxBytesReader(w, r.Body, 64<<10)
	dec := json.NewDecoder(r.Body)
	dec.DisallowUnknownFields()
	if err := dec.Decode(&req); err != nil {
		// An over-cap body is a distinct fault from malformed JSON — surface it as
		// 413, not a misleading "invalid_json" 400.
		if tooLarge, ok := errors.AsType[*http.MaxBytesError](err); ok {
			writeError(w, &thingserr.RequestTooLargeError{Limit: tooLarge.Limit})
			return
		}
		writeError(w, &thingserr.InvalidJSONError{Detail: err.Error()})
		return
	}
	// from is the observed status the compare-and-swap guards on; without it there
	// is nothing to compare, so it's required. Reject the empty case explicitly
	// rather than let an empty-string guard 409 against every real row.
	if req.From == "" {
		writeError(w, &thingserr.ValidationError{Field: "from", Message: "required"})
		return
	}
	if req.Status == "" {
		writeError(w, &thingserr.ValidationError{Field: "status", Message: "required"})
		return
	}
	conn, err := s.database.Conn(r.Context())
	if err != nil {
		writeError(w, err)
		return
	}
	defer s.database.Put(conn)

	status := db.Status(req.Status)
	from := db.Status(req.From)
	var thing db.Thing
	var outcome db.ClosureOutcome
	err = s.asOwner(conn, func() error {
		return db.WithTx(conn, func() error {
			before, err := db.GetThing(conn, r.PathValue("id"))
			if err != nil {
				return err
			}
			if before.Status != from {
				return &thingserr.StatusConflictError{Expected: string(from), Current: string(before.Status)}
			}
			if err := schema.ValidateMergedUpdate(before, db.UpdateParams{Status: &status, Message: req.Message}); err != nil {
				return err
			}

			// The stale-view check stays before schema validation so stale status writes
			// report 409 even when the requested transition would also fail a gate.
			var updateErr error
			thing, outcome, updateErr = db.UpdateLoadedThing(conn, before, db.UpdateParams{
				Status:   &status,
				IfStatus: &from,
				Message:  req.Message,
			})
			return updateErr
		})
	})
	if err != nil {
		writeError(w, err)
		return
	}
	// db.ThingResult flattens the thing and its cascade effects onto one JSON
	// object (Thing is embedded, so its fields marshal at the top level,
	// matching the CLI's `things update` output shape — effects is a normal
	// field alongside id, title, status, and the rest). Effects is empty (and
	// omitted) for a write that triggers no cascade. Same struct cmd/things's
	// emit path marshals, so the two surfaces can't drift.
	writeJSON(w, http.StatusOK, db.ThingResult{Thing: thing, Effects: db.EffectsFromClosure(outcome)})
}

// handleMeta serves the vocabularies the UI's controls need, sourced from the db
// at request time so the front-end never hardcodes a curated subset: statuses is
// the full lifecycle list (db.ValidStatuses) the write control offers, frontiers
// is the derived-value vocabulary (db.Frontiers) a status filter would match on,
// served as its own key so a filter control and its matcher can share one writer
// (the dashboard has no status facet today, so nothing reads it), terminal is the
// subset whose write requires a
// message (db.TerminalStatuses), and scopes is the set of project values the
// scope selector offers (db.DistinctScopes).
//
// store names the database behind this server and says whether it is the live
// one, so a client can show which store it is reading and whether the writes it
// offers are real. `live` is the binary's release tag rather than a comparison of
// paths: a non-release build resolves only THINGS_ISOLATED_DIR (internal/storage
// Resolve) and so can never be on the live store. Its one inaccuracy — a release
// binary aimed at a scratch THINGS_DIR reads as live — over-reports rather than
// under-reports, which is the direction a signal about irreversible writes should
// fail in.
func (s *Server) handleMeta(w http.ResponseWriter, r *http.Request) {
	conn, err := s.database.Conn(r.Context())
	if err != nil {
		writeError(w, err)
		return
	}
	defer s.database.Put(conn)

	scopes, err := db.DistinctScopes(conn)
	if err != nil {
		writeError(w, err)
		return
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"statuses":  db.ValidStatuses(),
		"frontiers": db.Frontiers(),
		"terminal":  db.TerminalStatuses(),
		"scopes":    scopes,
		"store": map[string]any{
			"path": s.database.Path(),
			"live": devhelpers.IsRelease,
		},
	})
}

func (s *Server) handleVersion(w http.ResponseWriter, _ *http.Request) {
	// Read on the server-lifetime context, not the request's: DataVersion pins
	// one connection whose interrupt binds to the acquiring call's context, so a
	// per-request context would interrupt every later read once that request
	// ended (see Server.baseContext).
	v, err := s.database.DataVersion(s.baseContext())
	if err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]int64{"data_version": v})
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	// An encode error here means the client went away mid-write — the status line
	// is already sent, so there's no HTTP error to return.
	_ = jsonutil.NewEncoder(w).Encode(v)
}

// writeError emits the same {error, code, detail} JSON shape the CLI uses (see
// cmd/things/main.go errorResponse), derived from the structured-error layer so
// the web and CLI carry one error contract. The HTTP status comes from the
// error code so a caller fault (missing or ambiguous id) reads as a 4xx, not a
// blanket 500.
func writeError(w http.ResponseWriter, err error) {
	se := thingserr.AsStructured(err)
	body := map[string]any{"error": err.Error(), "code": se.ErrorCode()}
	// Match the CLI's `omitempty` on detail: emit the key only when populated,
	// not "detail": null for codes that carry none.
	if detail := se.ErrorDetail(); len(detail) > 0 {
		body["detail"] = detail
	}
	writeJSON(w, statusForCode(se.ErrorCode()), body)
}

// statusForCode maps a structured error code to an HTTP status. A missing or
// ambiguous id and invalid input are caller faults (4xx); the "internal"
// catch-all and anything unrecognized are 500.
func statusForCode(code string) int {
	switch code {
	case "not_found":
		return http.StatusNotFound
	case "validation", "invalid_json", "ambiguous_prefix", "empty_update":
		return http.StatusBadRequest
	case "conflict", "open_descendants", "unachieved_goals", "task_parent_required", "goals_require_plan":
		// conflict: the status compare-and-swap missed — the row moved since the
		// client read it. open_descendants: a terminal close was refused because the
		// target still has open child_of descendants. unachieved_goals: a close was
		// refused because the target has no goal, or not every goal is achieved and
		// fresh. task_parent_required / goals_require_plan: a type invariant would
		// not hold once the write landed — the dashboard reaches the first by
		// canceling a plan whose task child is held by a second, non-qualifying
		// parent. All are "the current state conflicts with your request", the
		// human-facing 409 signal.
		return http.StatusConflict
	case "too_large":
		return http.StatusRequestEntityTooLarge
	default:
		return http.StatusInternalServerError
	}
}
