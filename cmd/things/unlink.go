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
	Payload
}

func (c *UnlinkCmd) Run(ctx context.Context, database *db.DB) error {
	return runEdgeStream(ctx, database, c.Source, c.Target, &c.Payload, "unlink",
		func(conn *sqlite.Conn, enc *json.Encoder, sourceID, targetID string, line linkLine, raw []byte) bool {
			if line.Type == "" {
				return writeLineError(enc, &thingserr.ValidationError{
					Field: "type", Message: "required",
				}, raw)
			}
			edge, err := db.DeleteEdge(conn, sourceID, targetID, db.DeleteEdgeParams{Type: line.Type, Message: line.Message})
			if err != nil {
				return writeLineError(enc, err, raw)
			}
			_ = enc.Encode(edge)
			return false
		})
}
