package main

import (
	"encoding/json"
	"fmt"
	"os"

	"zombiezen.com/go/sqlite"

	"github.com/michaeldwan/things/internal/db"
)

type UpdateCmd struct {
	ID   string `arg:"" help:"Thing ID or prefix."`
	JSON string `help:"JSON payload: {\"title\": \"...\", \"status\": \"...\", \"properties\": {\"k\": \"v\"}}. Property null deletes." required:""`
}

func (c *UpdateCmd) Run(conn *sqlite.Conn) error {
	var params db.UpdateParams
	if err := json.Unmarshal([]byte(c.JSON), &params); err != nil {
		return fmt.Errorf("invalid JSON: %w", err)
	}

	// Resolve prefix to full ID.
	existing, err := db.GetThingByPrefix(conn, c.ID)
	if err != nil {
		return err
	}

	thing, err := db.UpdateThing(conn, existing.ID, params)
	if err != nil {
		return err
	}

	return json.NewEncoder(os.Stdout).Encode(thing)
}
