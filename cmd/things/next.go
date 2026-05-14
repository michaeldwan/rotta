package main

import (
	"context"
	"encoding/json"
	"os"

	"github.com/michaeldwan/things/internal/db"
)

type NextCmd struct {
	Scope string `help:"Restrict to descendants of this thing (ID or prefix)."`
}

func (c *NextCmd) Run(ctx context.Context, database *db.DB) error {
	conn, err := database.Conn(ctx)
	if err != nil {
		return err
	}
	defer database.Put(conn)

	scopeID := ""
	if c.Scope != "" {
		scope, err := db.GetThingByPrefix(conn, c.Scope)
		if err != nil {
			return err
		}
		scopeID = scope.ID
	}

	thing, err := db.NextActionable(conn, scopeID)
	if err != nil {
		return err
	}
	if thing == nil {
		return nil
	}
	resp, err := buildShowResponse(conn, thing)
	if err != nil {
		return err
	}
	return json.NewEncoder(os.Stdout).Encode(resp)
}
