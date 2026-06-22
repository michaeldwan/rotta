package db

import (
	"encoding/json"
	"fmt"
	"strings"
	"time"

	"zombiezen.com/go/sqlite"

	"github.com/michaeldwan/things/internal/id"
	"github.com/michaeldwan/things/internal/provenance"
)

// Comment is a note attached to at most one thing. Post the standalone-table
// move, a comment is no longer a polymorphic `things` row reached by a
// relates_to edge: it is a row in `comments` homed on a single subject via
// thing_id (empty = floating in scope). Provenance lives in typed columns, not
// a properties bag.
type Comment struct {
	ID        string          `json:"id"`
	ThingID   string          `json:"thing_id,omitempty"`
	Title     string          `json:"title,omitempty"`
	Body      string          `json:"body"`
	Scope     json.RawMessage `json:"scope,omitempty"`
	CreatedAt string          `json:"created_at"`
	CreatedBy string          `json:"created_by,omitempty"`
	Session   string          `json:"session,omitempty"`
	UpdatedAt string          `json:"updated_at,omitempty"`
	UpdatedBy string          `json:"updated_by,omitempty"`
	// FromStatus/ToStatus tag a comment auto-written by a status flip with the
	// transition it accompanied (e.g. active→done). Both empty for a freestanding
	// `things comment`, which carries no transition.
	FromStatus Status `json:"from_status,omitempty"`
	ToStatus   Status `json:"to_status,omitempty"`
}

// commentColumns is the canonical read projection. created_at/updated_at are
// INTEGER epoch-ms (like every other table), so scanComment reads them with
// ColumnInt64 and FormatMS — no CAST.
const commentColumns = "id, thing_id, title, body, scope, created_at, created_by, session, updated_at, updated_by, from_status, to_status"

// commentColumnsC is commentColumns aliased for queries that JOIN comments as
// `c`. Keep in lockstep with commentColumns and scanComment.
const commentColumnsC = "c.id, c.thing_id, c.title, c.body, c.scope, c.created_at, c.created_by, c.session, c.updated_at, c.updated_by, c.from_status, c.to_status"

func scanComment(stmt *sqlite.Stmt) Comment {
	thingID := ""
	if stmt.ColumnType(1) != sqlite.TypeNull {
		thingID = stmt.ColumnText(1)
	}
	scope := json.RawMessage(nil)
	if s := stmt.ColumnText(4); s != "" {
		scope = json.RawMessage(s)
	}
	return Comment{
		ID:         stmt.ColumnText(0),
		ThingID:    thingID,
		Title:      stmt.ColumnText(2),
		Body:       stmt.ColumnText(3),
		Scope:      scope,
		CreatedAt:  FormatMS(stmt.ColumnInt64(5)),
		CreatedBy:  stmt.ColumnText(6),
		Session:    stmt.ColumnText(7),
		UpdatedAt:  FormatMS(stmt.ColumnInt64(8)),
		UpdatedBy:  stmt.ColumnText(9),
		FromStatus: Status(stmt.ColumnText(10)),
		ToStatus:   Status(stmt.ColumnText(11)),
	}
}

// CreateCommentParams holds the inputs for CreateComment. It carries only the
// fields the comment domain needs: Title and Body for content, Properties for
// provenance keys (created_by, session, scope) that the CLI stamps before the
// call.
type CreateCommentParams struct {
	Title      string                     `json:"title,omitempty"`
	Body       string                     `json:"body"`
	Properties map[string]json.RawMessage `json:"properties,omitempty"`
	// FromStatus/ToStatus tag the comment with a status transition. Set only by
	// UpdateThing when it routes a status flip's message to a comment; a
	// freestanding `things comment` leaves both empty.
	FromStatus Status `json:"-"`
	ToStatus   Status `json:"-"`
}

// CreateComment captures a comment — the one user-facing note primitive — as a
// row in the standalone comments table. It homes on at most one thing: zero
// targets leaves thing_id NULL (floating in scope), one target homes there, and
// more than one is rejected (a comment has a single home, not a fan-out). The
// comment's own columns are the provenance source of truth.
func CreateComment(conn *sqlite.Conn, p CreateCommentParams, targetIDs []string) (Comment, error) {
	if strings.TrimSpace(p.Body) == "" && strings.TrimSpace(p.Title) == "" {
		return Comment{}, &ValidationError{Field: "body", Message: "a comment requires a body (or title)"}
	}
	if len(targetIDs) > 1 {
		return Comment{}, &ValidationError{Field: "targets", Message: "a comment has at most one home"}
	}

	scope, err := deriveScope(p.Properties)
	if err != nil {
		return Comment{}, err
	}

	nowMs := time.Now().UnixMilli()
	actor := provenance.CurrentActor()
	c := Comment{
		ID:         id.New(),
		Title:      p.Title,
		Body:       p.Body,
		Scope:      scope,
		CreatedAt:  FormatMS(nowMs),
		CreatedBy:  propStringRaw(p.Properties, "created_by"),
		Session:    propStringRaw(p.Properties, "session"),
		UpdatedAt:  FormatMS(nowMs),
		UpdatedBy:  actor,
		FromStatus: p.FromStatus,
		ToStatus:   p.ToStatus,
	}
	if len(targetIDs) == 1 {
		c.ThingID = targetIDs[0]
	}

	var thingIDArg any
	if c.ThingID != "" {
		thingIDArg = c.ThingID
	}
	// from_status/to_status are NULL unless this comment tags a transition; an
	// empty Status binds NULL, keeping a freestanding comment untagged.
	var fromArg, toArg any
	if c.FromStatus != "" {
		fromArg = string(c.FromStatus)
	}
	if c.ToStatus != "" {
		toArg = string(c.ToStatus)
	}
	if err := Exec(conn,
		"INSERT INTO comments (id, thing_id, title, body, scope, created_at, created_by, session, updated_at, updated_by, from_status, to_status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
		c.ID, thingIDArg, c.Title, c.Body, string(scope), nowMs, c.CreatedBy, c.Session, nowMs, c.UpdatedBy, fromArg, toArg,
	); err != nil {
		return Comment{}, fmt.Errorf("create comment: %w", err)
	}
	return c, nil
}

// GetOwnComments returns the comments homed directly on thingID — the thing's
// OWN comments, surfaced on `things show` as the top-level comments[] projection.
// Ordered by creation time.
func GetOwnComments(conn *sqlite.Conn, thingID string) ([]Comment, error) {
	var comments []Comment
	err := Query(conn,
		"SELECT "+commentColumns+" FROM comments WHERE thing_id = ? AND deleted_at IS NULL ORDER BY created_at, id",
		func(stmt *sqlite.Stmt) error {
			comments = append(comments, scanComment(stmt))
			return nil
		},
		thingID,
	)
	if err != nil {
		return nil, fmt.Errorf("get own comments: %w", err)
	}
	return comments, nil
}

// GetAncestorComments returns the comments homed on a strict child_of ancestor
// of thingID (depth >= 1) — the comment-inheritance path: a note pinned to a
// plan travels down to every descendant, so an agent picking up a leaf sees the
// guidance pinned to the whole workstream in the same show call as the ancestor
// bodies. Nearest-first by ancestor depth, then creation time; diamonds dedup
// via GROUP BY.
func GetAncestorComments(conn *sqlite.Conn, thingID string) ([]Comment, error) {
	var comments []Comment
	err := Query(conn,
		ancestorsCTE+`
		SELECT `+commentColumnsC+`
		FROM ancestors a
		JOIN comments c ON c.thing_id = a.id AND c.deleted_at IS NULL
		GROUP BY c.id
		ORDER BY MIN(a.depth), c.created_at, c.id`,
		func(stmt *sqlite.Stmt) error {
			comments = append(comments, scanComment(stmt))
			return nil
		},
		thingID,
	)
	if err != nil {
		return nil, fmt.Errorf("get ancestor comments: %w", err)
	}
	return comments, nil
}

// propStringRaw reads a string-valued JSON property from a create payload's
// property bag, returning "" when absent or not a JSON string. Used to lift the
// stamped provenance (created_by, session) into the comment's typed columns.
func propStringRaw(props map[string]json.RawMessage, key string) string {
	raw, ok := props[key]
	if !ok {
		return ""
	}
	var s string
	if err := json.Unmarshal(raw, &s); err != nil {
		return ""
	}
	return s
}
