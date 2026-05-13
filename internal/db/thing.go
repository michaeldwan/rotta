package db

import (
	"fmt"
	"strings"
	"time"

	"zombiezen.com/go/sqlite"

	"github.com/michaeldwan/things/internal/id"
)

// Thing is a task, note, or other trackable item.
type Thing struct {
	ID        string `json:"id"`
	Title     string `json:"title"`
	Body      string `json:"body"`
	Status    string `json:"status"`
	CreatedAt string `json:"created_at"`
	UpdatedAt string `json:"updated_at"`
}

// CreateParams are the inputs for creating a new thing.
type CreateParams struct {
	Title string `json:"title"`
	Body  string `json:"body"`
}

// UpdateParams are the inputs for updating a thing. Nil fields are not changed.
type UpdateParams struct {
	Title  *string `json:"title"`
	Body   *string `json:"body"`
	Status *string `json:"status"`
}

// ListParams control filtering for ListThings.
type ListParams struct {
	Status []string `json:"status"`
}

var likeEscaper = strings.NewReplacer("%", "\\%", "_", "\\_")

var validStatuses = map[string]bool{
	"open":     true,
	"active":   true,
	"done":     true,
	"canceled": true,
}

func validateStatus(s string) error {
	if !validStatuses[s] {
		return fmt.Errorf("invalid status %q (must be open, active, done, or canceled)", s)
	}
	return nil
}

// thingColumns must match scanThing field order.
const thingColumns = "id, title, body, status, created_at, updated_at"

func scanThing(stmt *sqlite.Stmt) Thing {
	return Thing{
		ID:        stmt.ColumnText(0),
		Title:     stmt.ColumnText(1),
		Body:      stmt.ColumnText(2),
		Status:    stmt.ColumnText(3),
		CreatedAt: stmt.ColumnText(4),
		UpdatedAt: stmt.ColumnText(5),
	}
}

// CreateThing inserts a new thing. Status defaults to "open".
func CreateThing(conn *sqlite.Conn, p CreateParams) (Thing, error) {
	if p.Title == "" {
		return Thing{}, fmt.Errorf("title is required")
	}

	now := time.Now().UTC().Format(time.RFC3339)
	thing := Thing{
		ID:        id.New(),
		Title:     p.Title,
		Body:      p.Body,
		Status:    "open",
		CreatedAt: now,
		UpdatedAt: now,
	}

	err := Exec(conn,
		"INSERT INTO things (id, title, body, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
		thing.ID, thing.Title, thing.Body, thing.Status, thing.CreatedAt, thing.UpdatedAt,
	)
	if err != nil {
		return Thing{}, fmt.Errorf("create thing: %w", err)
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
		return Thing{}, fmt.Errorf("thing not found: %s", thingID)
	}
	return thing, nil
}

// GetThingByPrefix resolves a prefix to a single thing.
// Returns an error if the prefix is ambiguous or matches nothing.
func GetThingByPrefix(conn *sqlite.Conn, prefix string) (Thing, error) {
	prefix = strings.ToLower(prefix) // normalize user input; IDs are always lowercase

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
		return Thing{}, fmt.Errorf("thing not found: %s", prefix)
	}
	if len(things) > 1 {
		return Thing{}, fmt.Errorf("ambiguous prefix %q: matches %s and %s", prefix, things[0].ID, things[1].ID)
	}
	return things[0], nil
}

// ListThings returns things matching the given filters. Defaults to open only.
func ListThings(conn *sqlite.Conn, p ListParams) ([]Thing, error) {
	if len(p.Status) == 0 {
		p.Status = []string{"open"}
	}

	for _, s := range p.Status {
		if err := validateStatus(s); err != nil {
			return nil, err
		}
	}

	placeholders := make([]string, len(p.Status))
	args := make([]any, len(p.Status))
	for i, s := range p.Status {
		placeholders[i] = "?"
		args[i] = s
	}

	q := "SELECT " + thingColumns + " FROM things WHERE status IN (" +
		strings.Join(placeholders, ", ") + ") ORDER BY created_at ASC"

	var things []Thing
	err := Query(conn, q,
		func(stmt *sqlite.Stmt) error {
			things = append(things, scanThing(stmt))
			return nil
		},
		args...,
	)
	if err != nil {
		return nil, fmt.Errorf("list things: %w", err)
	}
	return things, nil
}

// UpdateThing applies a partial update and returns the full thing after.
func UpdateThing(conn *sqlite.Conn, thingID string, p UpdateParams) (Thing, error) {
	if p.Title == nil && p.Body == nil && p.Status == nil {
		return Thing{}, fmt.Errorf("empty update: no fields to change")
	}

	if p.Status != nil {
		if err := validateStatus(*p.Status); err != nil {
			return Thing{}, err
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

	now := time.Now().UTC().Format(time.RFC3339)
	sets = append(sets, "updated_at = ?")
	args = append(args, now)

	args = append(args, thingID)

	err := Exec(conn,
		"UPDATE things SET "+strings.Join(sets, ", ")+" WHERE id = ?",
		args...,
	)
	if err != nil {
		return Thing{}, fmt.Errorf("update thing: %w", err)
	}

	return GetThing(conn, thingID)
}
