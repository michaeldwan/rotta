package main

import (
	"context"
	"encoding/json"
	"os"

	"github.com/michaeldwan/things/internal/db"
	"github.com/michaeldwan/things/internal/thingserr"
)

type UnlinkCmd struct {
	Source string `arg:"" help:"Source thing ID or prefix."`
	Target string `arg:"" help:"Target thing ID or prefix."`
	JSON   string `help:"JSON payload: {\"type\":\"...\"}" required:""`
}

func (c *UnlinkCmd) Run(ctx context.Context, database *db.DB) error {
	conn, err := database.Conn(ctx)
	if err != nil {
		return err
	}
	defer database.Put(conn)

	var params db.DeleteEdgeParams
	if err := strictDecode(c.JSON, &params); err != nil {
		return err
	}
	if params.Type == "" {
		return &thingserr.ValidationError{Field: "type", Message: "required"}
	}

	source, target, err := resolvePair(conn, c.Source, c.Target)
	if err != nil {
		return err
	}

	edge, err := db.DeleteEdge(conn, source.ID, target.ID, params.Type)
	if err != nil {
		return err
	}
	return json.NewEncoder(os.Stdout).Encode(edge)
}
