package main

import (
	"context"

	"github.com/michaeldwan/things/internal/db"
)

// ReleaseCmd frees a thing that was claimed. Like ClaimCmd, it writes only the
// claims table (db.ClearClaim), never the thing's own row. No-op-safe: releasing
// an unclaimed thing is not an error.
type ReleaseCmd struct {
	IDs []string `arg:"" name:"id" help:"Thing IDs or prefixes to release; one JSON Lines (JSONL) result object per id, in input order."`

	// Token, when set, releases only claims that token holds (MCP). Empty
	// drops whoever's claim it is, as the CLI always does.
	Token string `kong:"-"`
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
	return c.exec(cliCaller(conn))
}

func (c *ReleaseCmd) exec(cl *caller) error {
	return emitEach(cl.out, c.IDs, func(id string) (any, error) {
		thing, err := db.GetThingByPrefix(cl.conn, id)
		if err != nil {
			return nil, err
		}
		if err := cl.release(thing.ID, c.Token); err != nil {
			return nil, err
		}
		return releaseResult{ThingID: thing.ID}, nil
	})
}
