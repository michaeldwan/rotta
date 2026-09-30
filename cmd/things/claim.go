package main

import (
	"context"
	"os"

	"github.com/michaeldwan/things/internal/db"
)

// ClaimCmd marks a thing as being worked right now. It writes only the claims
// table (db.SetClaim) — it never touches the thing's own updated_at/updated_by,
// so claiming never looks like an edit. A claimed thing carries a `claimed`
// signal alongside its own derived frontier (show/list render both) and drops
// out of plain `things ready`. A claim is a coordination lease: admission rejects
// only when a live claim is held by a different session, or when the thing is
// terminal (done/canceled) — a re-claim by the same session that already
// holds it is idempotent.
type ClaimCmd struct {
	IDs []string `arg:"" name:"id" help:"Thing IDs or prefixes to claim; one JSON Lines (JSONL) claim object per id, in input order."`
}

func (c *ClaimCmd) Run(ctx context.Context, database *db.DB) error {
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
		claim, err := db.SetClaim(conn, thing.ID)
		if err != nil {
			return nil, err
		}
		return claim, nil
	})
}
