package db

import (
	"encoding/json"
	"fmt"
	"sort"

	"zombiezen.com/go/sqlite"
)

// LogEntry.Kind values.
const (
	LogEntryKindChange = "change"
	LogEntryKindNote   = "note"
)

// noteType is the constant note_type a comment log entry carries. A comment is
// no longer a typed things row, so this label is derived, not stored.
const noteType = "comment"

// LogEntry is one row in `things log` output. Two shapes share the struct,
// discriminated by Kind: change-only fields and note-only fields stay zero
// in the other shape and are omitted via json tags.
type LogEntry struct {
	Kind      string `json:"kind"`
	ID        string `json:"id"`
	CreatedAt string `json:"created_at"`
	CreatedBy string `json:"created_by,omitempty"`
	Session   string `json:"session,omitempty"`
	Message   string `json:"message,omitempty"`

	Op           string          `json:"op,omitempty"`
	SubjectKind  string          `json:"subject_kind,omitempty"`
	ThingID      string          `json:"thing_id,omitempty"`
	EdgeSourceID string          `json:"edge_source_id,omitempty"`
	EdgeTargetID string          `json:"edge_target_id,omitempty"`
	EdgeType     string          `json:"edge_type,omitempty"`
	Diff         json.RawMessage `json:"diff,omitempty"`
	Context      json.RawMessage `json:"context,omitempty"`

	NoteType   string `json:"note_type,omitempty"`
	NoteStatus string `json:"note_status,omitempty"`
	NoteTitle  string `json:"note_title,omitempty"`
	NoteBody   string `json:"note_body,omitempty"`
}

// GetLog returns the merged chronological log for thingID:
//   - changes whose subject is this thing
//   - changes on edges where this thing is an endpoint
//   - one entry per linked note-thing (deduplicated across edge types and
//     directions), with its title, kind, status, and the message recorded
//     on its create change
//
// Result is ordered by (created_at, id) ascending. Nil when empty.
func GetLog(conn *sqlite.Conn, thingID string) ([]LogEntry, error) {
	changes, err := queryChanges(conn,
		"WHERE thing_id = ? OR edge_source_id = ? OR edge_target_id = ?",
		thingID, thingID, thingID)
	if err != nil {
		return nil, err
	}
	notes, err := getLinkedNotes(conn, thingID)
	if err != nil {
		return nil, err
	}

	entries := make([]LogEntry, 0, len(changes)+len(notes))
	for _, c := range changes {
		entries = append(entries, LogEntry{
			Kind:         LogEntryKindChange,
			ID:           c.ID,
			CreatedAt:    c.CreatedAt,
			CreatedBy:    c.Actor,
			Session:      c.Session,
			Op:           c.Op,
			SubjectKind:  c.SubjectKind,
			ThingID:      c.ThingID,
			EdgeSourceID: c.EdgeSourceID,
			EdgeTargetID: c.EdgeTargetID,
			EdgeType:     c.EdgeType,
			Message:      c.Message,
			Diff:         c.Diff,
			Context:      c.Context,
		})
	}
	entries = append(entries, notes...)

	// Each source slice is already ordered by (created_at, id); a full sort is
	// the simplest correct merge. Real n+m is small (history of one thing).
	sort.SliceStable(entries, func(i, j int) bool {
		if entries[i].CreatedAt != entries[j].CreatedAt {
			return entries[i].CreatedAt < entries[j].CreatedAt
		}
		return entries[i].ID < entries[j].ID
	})
	return entries, nil
}

// getLinkedNotes returns one entry per comment homed on thingID — the comments
// that live alongside this work. Post the standalone-table move a comment has a
// single home (comments.thing_id), so the old either-direction edge walk
// collapses to a thing_id lookup; provenance comes from the comment's own
// columns. A comment is immutable note content, so its log entry carries the
// constant note_type "comment" and note_status "done". Soft-deleted (retracted)
// comments are omitted.
func getLinkedNotes(conn *sqlite.Conn, thingID string) ([]LogEntry, error) {
	const q = `
		SELECT id, title, body, CAST(created_at AS INTEGER), created_by, session
		FROM comments
		WHERE thing_id = ? AND deleted_at IS NULL
		ORDER BY created_at, id`

	var entries []LogEntry
	err := Query(conn, q, func(stmt *sqlite.Stmt) error {
		entry := LogEntry{
			Kind:       LogEntryKindNote,
			ID:         stmt.ColumnText(0),
			NoteTitle:  stmt.ColumnText(1),
			NoteBody:   stmt.ColumnText(2),
			NoteStatus: string(StatusDone),
			NoteType:   noteType,
			CreatedAt:  FormatMS(stmt.ColumnInt64(3)),
			CreatedBy:  stmt.ColumnText(4),
			Session:    stmt.ColumnText(5),
		}
		entries = append(entries, entry)
		return nil
	}, thingID)
	if err != nil {
		return nil, fmt.Errorf("log: query linked comments: %w", err)
	}
	return entries, nil
}
