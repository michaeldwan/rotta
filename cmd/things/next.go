package main

import (
	"encoding/json"
	"os"

	"zombiezen.com/go/sqlite"

	"github.com/michaeldwan/things/internal/db"
)

type NextCmd struct {
	Scope string `help:"Restrict to descendants of this thing (ID or prefix)."`
}

func (c *NextCmd) Run(conn *sqlite.Conn) error {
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
