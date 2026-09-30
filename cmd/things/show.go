package main

import (
	"context"

	"github.com/michaeldwan/things/internal/db"
	"github.com/michaeldwan/things/internal/fieldselect"
	"github.com/michaeldwan/things/internal/view"
)

// showAllowed extends thingAllowed with the fields the detail view synthesizes
// onto the response.
var showAllowed = thingAllowed.With("inherited_context", "siblings", "comments")

type ShowCmd struct {
	IDs    []string `arg:"" name:"id" help:"Thing IDs or prefixes; one JSON Lines (JSONL) object per id, in input order."`
	Fields string   `help:"Comma-separated dotted paths to project, or a named set: all (default, full shape) or slim (id,title,status)."`
}

func (c *ShowCmd) Run(ctx context.Context, database *db.DB) error {
	conn, err := database.Conn(ctx)
	if err != nil {
		return err
	}
	defer database.Put(conn)
	return c.exec(cliCaller(conn))
}

func (c *ShowCmd) exec(cl *caller) error {
	sel, err := resolveSelector(c.Fields, showSets)
	if err != nil {
		return err
	}

	return emitEach(cl.out, c.IDs, func(id string) (any, error) {
		thing, err := db.GetThingByPrefix(cl.conn, id)
		if err != nil {
			return nil, err
		}
		detail, err := view.Compose(cl.conn, &thing)
		if err != nil {
			return nil, err
		}
		// show projects a view.Detail (thing + comments + inherited context +
		// siblings), not a bare record type, so it can't route through
		// projectRecord — it open-codes the same ToMap + Project + orderize.
		m, err := fieldselect.ToMap(detail)
		if err != nil {
			return nil, err
		}
		return orderize(sel.Project(m)), nil
	})
}
