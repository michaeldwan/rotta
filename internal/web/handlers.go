package web

import (
	"encoding/json"
	"errors"
	"net/http"

	"github.com/michaeldwan/things/internal/db"
	"github.com/michaeldwan/things/internal/thingserr"
	"github.com/michaeldwan/things/internal/view"
)

func (s *Server) handleForest(w http.ResponseWriter, r *http.Request) {
	conn, err := s.database.Conn(r.Context())
	if err != nil {
		writeError(w, err)
		return
	}
	defer s.database.Put(conn)

	// scope is the project filter: a single facet value, or empty/"all" for the
	// whole forest. Mirrors the UI's scope selector (all + one project at a time).
	var scopes []string
	if scope := r.URL.Query().Get("scope"); scope != "" && scope != "all" {
		scopes = []string{scope}
	}

	// view.Forest is the shared assembly (roots + child_of subtrees, effective
	// status derived, N/M-done rollup folded); the UI renders from it directly.
	forest, err := view.Forest(conn, scopes)
	if err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, forest)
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

// statusWriteRequest is the body of POST /api/things/{id}/status. From is the
// status the client observed (the compare-and-swap guard); Status is the target.
// Message routes to a comment homed on the thing and is required for terminal
// targets (done/canceled), enforced by the same db gate the CLI hits.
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
		var tooLarge *http.MaxBytesError
		if errors.As(err, &tooLarge) {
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

	// IfStatus carries the observed status into the in-tx compare-and-swap guard;
	// a mismatch comes back as StatusConflictError and maps to 409. All other
	// validation and gates (valid status, terminal-message, outcome) are the db
	// layer's, identical to `things update`.
	status := db.Status(req.Status)
	from := db.Status(req.From)
	thing, err := db.UpdateThing(conn, r.PathValue("id"), db.UpdateParams{
		Status:   &status,
		IfStatus: &from,
		Message:  req.Message,
	})
	if err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, thing)
}

// handleMeta serves the vocabularies the UI's controls need, sourced from the db
// at request time so the front-end never hardcodes a curated subset: statuses is
// the full lifecycle list (db.ValidStatuses), terminal is the subset whose write
// requires a message (db.TerminalStatuses), and scopes is the set of project
// values the scope selector offers (db.DistinctScopes, read from the live store).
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
		"statuses": db.ValidStatuses(),
		"terminal": db.TerminalStatuses(),
		"scopes":   scopes,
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
	_ = json.NewEncoder(w).Encode(v)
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
	case "conflict":
		// The status compare-and-swap missed: the row moved since the client read
		// it. 409 is the human-facing "your view is stale" signal.
		return http.StatusConflict
	case "too_large":
		return http.StatusRequestEntityTooLarge
	default:
		return http.StatusInternalServerError
	}
}
