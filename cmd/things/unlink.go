package main

import (
	"context"

	"github.com/michaeldwan/things/internal/db"
)

type UnlinkCmd struct {
	Source string `arg:"" optional:"" help:"Source thing ID or prefix (singular fast path)."`
	Target string `arg:"" optional:"" help:"Target thing ID or prefix (singular fast path)."`
	Fields string `help:"Comma-separated dotted paths to project the deleted edge, or a named set: all or slim. Default (omitted) is the trimmed edge default."`
	Payload
}

func (c *UnlinkCmd) Run(ctx context.Context, database *db.DB) error {
	conn, err := database.Conn(ctx)
	if err != nil {
		return err
	}
	defer database.Put(conn)
	return c.exec(cliCaller(conn))
}

func (c *UnlinkCmd) exec(cl *caller) error {
	return runEdgeStream(cl, c.Source, c.Target, &c.Payload, c.Fields, "unlink", true)
}
