package main

import (
	"encoding/json"
	"os"

	"zombiezen.com/go/sqlite"

	"github.com/michaeldwan/things/internal/db"
)

type ShowCmd struct {
	ID string `arg:"" help:"Thing ID or prefix."`
}

func (c *ShowCmd) Run(conn *sqlite.Conn) error {
	thing, err := db.GetThingByPrefix(conn, c.ID)
	if err != nil {
		return err
	}

	return json.NewEncoder(os.Stdout).Encode(thing)
}
