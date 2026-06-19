package web

import (
	"encoding/json"
	"net/http"

	"github.com/michaeldwan/things/internal/db"
	"github.com/michaeldwan/things/internal/thingserr"
)

func (s *Server) handleForest(w http.ResponseWriter, r *http.Request) {
	conn, err := s.database.Conn(r.Context())
	if err != nil {
		writeError(w, err)
		return
	}
	defer s.database.Put(conn)

	forest, err := db.LoadForest(conn)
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
	writeJSON(w, http.StatusOK, thing)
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
	default:
		return http.StatusInternalServerError
	}
}
