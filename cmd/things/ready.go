package main

import (
	"context"
	"encoding/json"
	"os"

	"github.com/michaeldwan/things/internal/db"
)

type ReadyCmd struct {
	Scope string `help:"Restrict to descendants of this thing (ID or prefix)."`
}

func (c *ReadyCmd) Run(ctx context.Context, database *db.DB) error {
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

	candidates, err := db.ListReady(conn, scopeID)
	if err != nil {
		return err
	}

	enc := json.NewEncoder(os.Stdout)
	for i := range candidates {
		if err := enc.Encode(candidates[i]); err != nil {
			return err
		}
	}
	return nil
}
