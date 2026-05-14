package main

import (
	"context"
	"encoding/json"
	"os"

	"github.com/michaeldwan/things/internal/db"
)

type LinkCmd struct {
	Source string `arg:"" help:"Source thing ID or prefix."`
	Target string `arg:"" help:"Target thing ID or prefix."`
	JSON   string `help:"JSON payload: {\"type\":\"child_of|blocks|duplicate_of|supersedes|relates_to\",\"reason\":\"...\"}" required:""`
}

func (c *LinkCmd) Run(ctx context.Context, database *db.DB) error {
	conn, err := database.Conn(ctx)
	if err != nil {
		return err
	}
	defer database.Put(conn)

	var params db.CreateEdgeParams
	if err := strictDecode(c.JSON, &params); err != nil {
		return err
	}

	source, target, err := resolvePair(conn, c.Source, c.Target)
	if err != nil {
		return err
	}

	edge, err := db.CreateEdge(conn, source.ID, target.ID, params)
	if err != nil {
		return err
	}
	return json.NewEncoder(os.Stdout).Encode(edge)
}
