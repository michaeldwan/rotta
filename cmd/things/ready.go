package main

import (
	"context"
	"encoding/json"
	"os"

	"github.com/michaeldwan/things/internal/db"
	"github.com/michaeldwan/things/internal/fieldselect"
)

type ReadyCmd struct {
	Scope  string `help:"Restrict to descendants of this thing (ID or prefix)."`
	Fields string `help:"Comma-separated dotted paths to project, or 'all' for full shape. Default is a compact set."`
	projectFlags
}

func (c *ReadyCmd) Run(ctx context.Context, database *db.DB) error {
	conn, err := database.Conn(ctx)
	if err != nil {
		return err
	}
	defer database.Put(conn)

	sel, err := resolveSelector(c.Fields, readyAllowed, readyDefaults)
	if err != nil {
		return err
	}

	scopeID := ""
	if c.Scope != "" {
		scope, err := db.GetThingByPrefix(conn, c.Scope)
		if err != nil {
			return err
		}
		scopeID = scope.ID
	}

	projectScope, err := c.scope()
	if err != nil {
		return err
	}

	candidates, err := db.ListReady(conn, db.ListReadyParams{ScopeID: scopeID, Projects: projectScope})
	if err != nil {
		return err
	}

	enc := json.NewEncoder(os.Stdout)
	for i := range candidates {
		m, err := fieldselect.ToMap(candidates[i])
		if err != nil {
			return err
		}
		if err := enc.Encode(orderize(sel.Project(m))); err != nil {
			return err
		}
	}
	return nil
}
