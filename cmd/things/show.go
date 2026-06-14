package main

import (
	"context"
	"encoding/json"
	"os"

	"zombiezen.com/go/sqlite"

	"github.com/michaeldwan/things/internal/db"
	"github.com/michaeldwan/things/internal/fieldselect"
)

// showAllowed extends thingAllowed with the fields show synthesizes onto the
// response.
var showAllowed = thingAllowed.With("inherited_context", "siblings", "comments")

type ShowCmd struct {
	ID     string `arg:"" help:"Thing ID or prefix."`
	Fields string `help:"Comma-separated dotted paths to project, or 'all' (default) for full shape."`
}

type inheritedEntry struct {
	ID    string `json:"id"`
	Title string `json:"title"`
	Body  string `json:"body"`
	// Kind marks an entry's origin: unset for an inherited ancestor body,
	// "comment" for a note attached via `things comment` to an ancestor. Lets a
	// consumer tell guidance from decomposition context.
	Kind string `json:"kind,omitempty"`
	// Provenance — populated only for comment entries (an ancestor's note),
	// left empty for ancestor plan-body entries. created_at is the comment row's
	// timestamp; created_by/session come from its properties.
	CreatedAt string `json:"created_at,omitempty"`
	CreatedBy string `json:"created_by,omitempty"`
	Session   string `json:"session,omitempty"`
}

// commentEntry is a thing's own comment, surfaced first-class with full body
// and inline provenance — never as an edge ref.
type commentEntry struct {
	ID        string `json:"id"`
	Body      string `json:"body"`
	CreatedAt string `json:"created_at"`
	CreatedBy string `json:"created_by,omitempty"`
	Session   string `json:"session,omitempty"`
}

type showResponse struct {
	*db.Thing
	Comments         []commentEntry   `json:"comments,omitempty"`
	InheritedContext []inheritedEntry `json:"inherited_context,omitempty"`
	Siblings         []db.EdgeRef     `json:"siblings,omitempty"`
}

func (c *ShowCmd) Run(ctx context.Context, database *db.DB) error {
	conn, err := database.Conn(ctx)
	if err != nil {
		return err
	}
	defer database.Put(conn)

	sel, err := resolveSelector(c.Fields, showAllowed, fieldselect.Selector{All: true})
	if err != nil {
		return err
	}

	thing, err := db.GetThingByPrefix(conn, c.ID)
	if err != nil {
		return err
	}
	resp, err := buildShowResponse(conn, &thing)
	if err != nil {
		return err
	}
	m, err := toJSONMap(resp)
	if err != nil {
		return err
	}
	return json.NewEncoder(os.Stdout).Encode(orderize(sel.Project(m)))
}

func buildShowResponse(conn *sqlite.Conn, thing *db.Thing) (showResponse, error) {
	plans, err := db.WalkPlanAncestors(conn, thing.ID)
	if err != nil {
		return showResponse{}, err
	}
	sibs, err := db.GetSiblings(conn, thing.ID)
	if err != nil {
		return showResponse{}, err
	}
	ownComments, err := db.GetOwnComments(conn, thing.ID)
	if err != nil {
		return showResponse{}, err
	}
	ancestorComments, err := db.GetAncestorComments(conn, thing.ID)
	if err != nil {
		return showResponse{}, err
	}

	resp := showResponse{Thing: thing}
	for _, cm := range ownComments {
		resp.Comments = append(resp.Comments, commentEntry{
			ID:        cm.ID,
			Body:      cm.Body,
			CreatedAt: cm.CreatedAt,
			CreatedBy: propString(cm.Properties, "created_by"),
			Session:   propString(cm.Properties, "session"),
		})
	}
	for _, p := range plans {
		resp.InheritedContext = append(resp.InheritedContext, inheritedEntry{
			ID: p.ID, Title: p.Title, Body: p.Body,
		})
	}
	for _, cm := range ancestorComments {
		resp.InheritedContext = append(resp.InheritedContext, inheritedEntry{
			ID: cm.ID, Title: cm.Title, Body: cm.Body, Kind: "comment",
			CreatedAt: cm.CreatedAt,
			CreatedBy: propString(cm.Properties, "created_by"),
			Session:   propString(cm.Properties, "session"),
		})
	}
	for _, s := range sibs {
		resp.Siblings = append(resp.Siblings, db.EdgeRef{
			ID: s.ID, Title: s.Title, Status: s.Status,
		})
	}
	return resp, nil
}

// propString reads a string-valued property, returning "" when the key is
// absent or not a JSON string. Used to lift comment provenance (created_by,
// session) out of the properties bag onto the flat projection.
func propString(props map[string]json.RawMessage, key string) string {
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
