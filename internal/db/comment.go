package db

import (
	"fmt"
	"strings"
	"time"

	"github.com/invopop/jsonschema"
	"zombiezen.com/go/sqlite"

	"github.com/michaeldwan/things/internal/id"
	"github.com/michaeldwan/things/internal/provenance"
)

// Comment carries context or a stated decision, homed on exactly one thing.
// Post the standalone-table move, a comment is no longer a polymorphic `things`
// row reached by a relates_to edge: it is a row in `comments` homed on a single
// subject via thing_id (mandatory). A comment's scope is its owning thing's,
// derived on read, never stored. Provenance lives in typed columns, not a
// properties bag.
type Comment struct {
	ID        string `json:"id"`
	ThingID   string `json:"thing_id"`
	Title     string `json:"title,omitempty"`
	Body      string `json:"body"`
	CreatedAt string `json:"created_at"`
	CreatedBy string `json:"created_by,omitempty"`
	Session   string `json:"session,omitempty"`
	UpdatedAt string `json:"updated_at,omitempty"`
	UpdatedBy string `json:"updated_by,omitempty"`
	// FromStatus/ToStatus tag a comment auto-written by a status flip with the
	// transition it accompanied (e.g. open→done). Both empty for a freestanding
	// `things comment`, which carries no transition.
	FromStatus Status `json:"from_status,omitempty"`
	ToStatus   Status `json:"to_status,omitempty"`
}

// commentColumns is the canonical read projection. created_at/updated_at are
// INTEGER epoch-ms (like every other table), so scanComment reads them with
// ColumnInt64 and FormatMS — no CAST.
const commentColumns = "id, thing_id, title, body, created_at, created_by, session, updated_at, updated_by, from_status, to_status"

// commentColumnsC is commentColumns aliased for queries that JOIN comments as
// `c`. Keep in lockstep with commentColumns and scanComment.
const commentColumnsC = "c.id, c.thing_id, c.title, c.body, c.created_at, c.created_by, c.session, c.updated_at, c.updated_by, c.from_status, c.to_status"

func scanComment(stmt *sqlite.Stmt) Comment {
	return Comment{
		ID:         stmt.ColumnText(0),
		ThingID:    stmt.ColumnText(1),
		Title:      stmt.ColumnText(2),
		Body:       stmt.ColumnText(3),
		CreatedAt:  FormatMS(stmt.ColumnInt64(4)),
		CreatedBy:  stmt.ColumnText(5),
		Session:    stmt.ColumnText(6),
		UpdatedAt:  FormatMS(stmt.ColumnInt64(7)),
		UpdatedBy:  stmt.ColumnText(8),
		FromStatus: Status(stmt.ColumnText(9)),
		ToStatus:   Status(stmt.ColumnText(10)),
	}
}

// CreateCommentParams holds the inputs for CreateComment: Title and Body for
// content. Provenance (created_by, session) is read directly from the process,
// not passed in.
type CreateCommentParams struct {
	Title string `json:"title,omitempty"`
	Body  string `json:"body"`
	// FromStatus/ToStatus tag the comment with a status transition. Set only by
	// UpdateThing when it routes a status flip's message to a comment; a
	// freestanding `things comment` leaves both empty.
	FromStatus Status `json:"-"`
	ToStatus   Status `json:"-"`
}

// CommentDeclaration is one comment entry inside an update/apply payload. It
// is merge-only: a matched live comment may only be removed for now. Comment
// creation stays on things comment, and editing isn't supported yet.
type CommentDeclaration struct {
	// ID names the live comment homed on the thing to remove.
	ID *string `json:"id,omitempty"`
	// Remove must be true. Omission never deletes.
	Remove bool `json:"remove,omitempty"`
}

// JSONSchemaExtend bounds a comment declaration to its remove-only merge
// shape. Both fields are required; update/apply validate the named comment's
// liveness and ownership at runtime.
func (CommentDeclaration) JSONSchemaExtend(s *jsonschema.Schema) {
	s.AdditionalProperties = jsonschema.FalseSchema
	if p, ok := s.Properties.Get("id"); ok {
		p.Description = "Merge-only (update/apply): names a live comment homed on this thing. Rejected on create — use things comment to create a comment."
	}
	if p, ok := s.Properties.Get("remove"); ok {
		p.Const = true
		p.Description = "Merge-only (update/apply): must be true to tombstone the matched comment. Creation and editing are not supported here."
	}
	s.Required = []string{"id", "remove"}
}

// CreateComment captures a comment as a row in the standalone comments table.
// It homes on exactly one thing: zero targets is rejected (a comment must have a
// home) and more than one is rejected (a comment has a single home, not a
// fan-out). A comment's scope is its owning thing's, derived on read, never
// stored. The comment's own columns are the provenance source of truth.
func CreateComment(conn *sqlite.Conn, p CreateCommentParams, targetIDs []string) (Comment, error) {
	if strings.TrimSpace(p.Body) == "" && strings.TrimSpace(p.Title) == "" {
		return Comment{}, &ValidationError{Field: "body", Message: "a comment requires a body (or title)"}
	}
	if len(targetIDs) != 1 {
		return Comment{}, &ValidationError{Field: "targets", Message: "a comment has exactly one home"}
	}

	nowMs := time.Now().UnixMilli()
	actor := provenance.CurrentActor()
	c := Comment{
		ID:      id.New(),
		ThingID: targetIDs[0],
		Title:   p.Title,
		Body:    p.Body,
		// created_by/session are stamped from provenance, the same source the
		// things identity columns use — a comment records who/which-run wrote it
		// directly, not via the caller's property bag (which no longer carries
		// them; provenance.Detect stopped double-recording them as properties).
		CreatedAt:  FormatMS(nowMs),
		CreatedBy:  actor,
		Session:    provenance.CurrentSession(),
		UpdatedAt:  FormatMS(nowMs),
		UpdatedBy:  actor,
		FromStatus: p.FromStatus,
		ToStatus:   p.ToStatus,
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
		"INSERT INTO comments (id, thing_id, title, body, created_at, created_by, session, updated_at, updated_by, from_status, to_status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
		c.ID, c.ThingID, c.Title, c.Body, nowMs, c.CreatedBy, c.Session, nowMs, c.UpdatedBy, fromArg, toArg,
	); err != nil {
		return Comment{}, fmt.Errorf("create comment: %w", err)
	}
	return c, nil
}

// DeleteComment soft-deletes one comment, retaining it for audit history while
// removing it from all normal comment reads. It's a no-op if the comment is
// already deleted or doesn't exist; ReconcileComments validates ownership and
// liveness before it reaches this function.
func DeleteComment(conn *sqlite.Conn, commentID string) error {
	return deleteComment(conn, commentID, time.Now().UnixMilli(), provenance.CurrentActor())
}

func deleteComment(conn *sqlite.Conn, commentID string, nowMs int64, actor string) error {
	if err := Exec(conn,
		"UPDATE comments SET deleted_at = ?, updated_at = ?, updated_by = ? WHERE id = ? AND deleted_at IS NULL",
		nowMs, nowMs, actor, commentID); err != nil {
		return fmt.Errorf("delete comment %q: %w", commentID, err)
	}
	return nil
}

// ReconcileComments applies a remove-only comments merge payload to the live
// comments homed on thingID. An empty payload is a no-op. Each entry must name
// one live comment exactly once and set remove:true.
func ReconcileComments(conn *sqlite.Conn, thingID string, decls []CommentDeclaration) error {
	if len(decls) == 0 {
		return nil
	}

	live, err := liveCommentIDs(conn, thingID)
	if err != nil {
		return err
	}
	seen := map[string]bool{}
	for i, d := range decls {
		if d.ID == nil {
			return &ValidationError{Field: commentField(i, "id"), Message: "requires an id (remove a comment homed on this thing)"}
		}
		if !d.Remove {
			return &ValidationError{Field: commentField(i, "remove"), Message: "must be true; comment entries only support removal"}
		}

		commentID := *d.ID
		if seen[commentID] {
			return &ValidationError{Field: commentField(i, "id"), Message: fmt.Sprintf("comment id %q named more than once in one payload", commentID)}
		}
		seen[commentID] = true
		if !live[commentID] {
			return &ValidationError{Field: commentField(i, "id"), Message: fmt.Sprintf("unknown comment id %q on this thing", commentID)}
		}
		if err := DeleteComment(conn, commentID); err != nil {
			return err
		}
	}
	return nil
}

func commentField(i int, name string) string {
	return fmt.Sprintf("comments.%d.%s", i, name)
}

func liveCommentIDs(conn *sqlite.Conn, thingID string) (map[string]bool, error) {
	ids := map[string]bool{}
	err := Query(conn,
		"SELECT id FROM comments WHERE thing_id = ? AND deleted_at IS NULL",
		func(stmt *sqlite.Stmt) error {
			ids[stmt.ColumnText(0)] = true
			return nil
		},
		thingID,
	)
	if err != nil {
		return nil, fmt.Errorf("live comment ids: %w", err)
	}
	return ids, nil
}

// LatestCommentCreatedAt returns the latest live comment creation timestamp for
// each named thing. Things without comments are omitted from the result.
func LatestCommentCreatedAt(conn *sqlite.Conn, thingIDs []string) (map[string]string, error) {
	latest := make(map[string]string, len(thingIDs))
	uniqueIDs := make([]string, 0, len(thingIDs))
	seen := make(map[string]bool, len(thingIDs))
	for _, thingID := range thingIDs {
		if seen[thingID] {
			continue
		}
		seen[thingID] = true
		uniqueIDs = append(uniqueIDs, thingID)
	}
	if len(uniqueIDs) == 0 {
		return latest, nil
	}

	variableLimit := int(conn.Limit(sqlite.LimitVariableNumber, -1))
	if variableLimit < 1 {
		return nil, fmt.Errorf("latest comment timestamps: SQLite variable limit is %d", variableLimit)
	}
	for start := 0; start < len(uniqueIDs); start += variableLimit {
		chunk := uniqueIDs[start:min(start+variableLimit, len(uniqueIDs))]
		placeholders := make([]string, len(chunk))
		args := make([]any, len(chunk))
		for i, thingID := range chunk {
			placeholders[i] = "?"
			args[i] = thingID
		}
		query := "SELECT thing_id, MAX(created_at) FROM comments WHERE deleted_at IS NULL AND thing_id IN (" +
			strings.Join(placeholders, ", ") + ") GROUP BY thing_id"
		if err := Query(conn, query, func(stmt *sqlite.Stmt) error {
			latest[stmt.ColumnText(0)] = FormatMS(stmt.ColumnInt64(1))
			return nil
		}, args...); err != nil {
			return nil, fmt.Errorf("latest comment timestamps: %w", err)
		}
	}
	return latest, nil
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

// GetAncestorComments returns comments homed on strict child_of ancestors of
// thingID (depth >= 1). A comment pinned to an ancestor travels to every
// descendant, so a leaf's show call includes that guidance with the inherited
// bodies. Results are nearest-first by ancestor depth, then creation time;
// diamonds deduplicate through GROUP BY.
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
