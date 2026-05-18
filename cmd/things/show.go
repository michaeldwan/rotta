package main

import (
	"context"
	"encoding/json"
	"os"

	"zombiezen.com/go/sqlite"

	"github.com/michaeldwan/things/internal/db"
	"github.com/michaeldwan/things/internal/fieldselect"
)

// showAllowed extends thingAllowed with the two fields show synthesizes onto
// the response.
var showAllowed = thingAllowed.With("inherited_context", "siblings")

type ShowCmd struct {
	ID     string `arg:"" help:"Thing ID or prefix."`
	Fields string `help:"Comma-separated dotted paths to project, or 'all' (default) for full shape."`
}

type inheritedEntry struct {
	ID    string `json:"id"`
	Title string `json:"title"`
	Body  string `json:"body"`
}

type siblingEntry struct {
	ID     string `json:"id"`
	Title  string `json:"title"`
	Status string `json:"status"`
}

type showResponse struct {
	*db.Thing
	InheritedContext []inheritedEntry `json:"inherited_context,omitempty"`
	Siblings         []siblingEntry   `json:"siblings,omitempty"`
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

	resp := showResponse{Thing: thing}
	for _, p := range plans {
		resp.InheritedContext = append(resp.InheritedContext, inheritedEntry{
			ID: p.ID, Title: p.Title, Body: p.Body,
		})
	}
	for _, s := range sibs {
		resp.Siblings = append(resp.Siblings, siblingEntry{
			ID: s.ID, Title: s.Title, Status: s.Status,
		})
	}
	return resp, nil
}
