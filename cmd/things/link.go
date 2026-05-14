package main

import (
	"encoding/json"
	"fmt"
	"os"

	"zombiezen.com/go/sqlite"

	"github.com/michaeldwan/things/internal/db"
)

type LinkCmd struct {
	Source string `arg:"" help:"Source thing ID or prefix."`
	Target string `arg:"" help:"Target thing ID or prefix."`
	JSON   string `help:"JSON payload: {\"type\":\"child_of|blocks|duplicate_of|supersedes|relates_to\",\"reason\":\"...\"}" required:""`
}

func (c *LinkCmd) Run(conn *sqlite.Conn) error {
	var params db.CreateEdgeParams
	if err := json.Unmarshal([]byte(c.JSON), &params); err != nil {
		return fmt.Errorf("invalid JSON: %w", err)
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
