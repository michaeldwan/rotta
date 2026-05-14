package main

import (
	"encoding/json"
	"fmt"
	"os"

	"zombiezen.com/go/sqlite"

	"github.com/michaeldwan/things/internal/db"
)

type UnlinkCmd struct {
	Source string `arg:"" help:"Source thing ID or prefix."`
	Target string `arg:"" help:"Target thing ID or prefix."`
	JSON   string `help:"JSON payload: {\"type\":\"...\"}" required:""`
}

func (c *UnlinkCmd) Run(conn *sqlite.Conn) error {
	var params db.DeleteEdgeParams
	if err := json.Unmarshal([]byte(c.JSON), &params); err != nil {
		return fmt.Errorf("invalid JSON: %w", err)
	}
	if params.Type == "" {
		return fmt.Errorf("type is required")
	}

	source, target, err := resolvePair(conn, c.Source, c.Target)
	if err != nil {
		return err
	}

	if err := db.DeleteEdge(conn, source.ID, target.ID, params.Type); err != nil {
		return err
	}
	return json.NewEncoder(os.Stdout).Encode(struct{}{})
}
