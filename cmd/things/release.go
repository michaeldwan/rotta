package main

import (
	"context"
	"os"

	"github.com/michaeldwan/things/internal/db"
)

// ReleaseCmd frees a thing that was claimed. Like ClaimCmd, it writes only the
// claims table (db.ClearClaim), never the thing's own row. No-op-safe: releasing
// an unclaimed thing is not an error.
type ReleaseCmd struct {
	IDs []string `arg:"" name:"id" help:"Thing IDs or prefixes to release; one JSON Lines (JSONL) result object per id, in input order."`
}

// releaseResult is the JSON shape emitted per id: just the thing_id, since
// ClearClaim leaves nothing else to report.
type releaseResult struct {
	ThingID string `json:"thing_id"`
}

func (c *ReleaseCmd) Run(ctx context.Context, database *db.DB) error {
	conn, err := database.Conn(ctx)
	if err != nil {
		return err
	}
	defer database.Put(conn)

	return emitEach(os.Stdout, c.IDs, func(id string) (any, error) {
		thing, err := db.GetThingByPrefix(conn, id)
		if err != nil {
			return nil, err
		}
		if err := db.ClearClaim(conn, thing.ID); err != nil {
			return nil, err
		}
		return releaseResult{ThingID: thing.ID}, nil
	})
}
