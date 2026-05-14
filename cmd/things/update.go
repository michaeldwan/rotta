package main

import (
	"context"
	"encoding/json"
	"os"

	"github.com/michaeldwan/things/internal/db"
)

type UpdateCmd struct {
	ID   string `arg:"" help:"Thing ID or prefix."`
	JSON string `help:"JSON payload: {\"title\": \"...\", \"status\": \"...\", \"properties\": {\"k\": \"v\"}}. Property null deletes." required:""`
}

func (c *UpdateCmd) Run(ctx context.Context, database *db.DB) error {
	conn, err := database.Conn(ctx)
	if err != nil {
		return err
	}
	defer database.Put(conn)

	var params db.UpdateParams
	if err := strictDecode(c.JSON, &params); err != nil {
		return err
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
