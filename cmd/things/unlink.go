package main

import (
	"context"
	"encoding/json"

	"zombiezen.com/go/sqlite"

	"github.com/michaeldwan/things/internal/db"
	"github.com/michaeldwan/things/internal/thingserr"
)

type UnlinkCmd struct {
	Source string `arg:"" optional:"" help:"Source thing ID or prefix (singular fast path)."`
	Target string `arg:"" optional:"" help:"Target thing ID or prefix (singular fast path)."`
	Fields string `help:"Comma-separated dotted paths to project the deleted edge, or a named set: all or slim. Default (omitted) is the trimmed edge default."`
	Payload
}

func (c *UnlinkCmd) Run(ctx context.Context, database *db.DB) error {
	sel, err := resolveSelector(c.Fields, edgeSets)
	if err != nil {
		return err
	}
	return runEdgeStream(ctx, database, c.Source, c.Target, &c.Payload, "unlink",
		func(conn *sqlite.Conn, enc *json.Encoder, sourceID, targetID string, line linkLine, raw []byte) bool {
			if line.Type == "" {
				return writeLineError(enc, &thingserr.ValidationError{
					Field: "type", Message: "required",
				}, raw)
			}
			edge, err := db.DeleteEdge(conn, sourceID, targetID, db.DeleteEdgeParams{Type: line.Type})
			if err != nil {
				return writeLineError(enc, err, raw)
			}
			return emitProjected(enc, edge, sel, raw)
		})
}
