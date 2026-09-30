package main

import (
	"context"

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

	// Token is the claim token a token-holding caller (MCP) presents; the CLI
	// claims by session and never sets it. Empty mints one on the first claim,
	// and the rest of the ids are claimed with that same token.
	Token string `kong:"-"`
}

func (c *ClaimCmd) Run(ctx context.Context, database *db.DB) error {
	conn, err := database.Conn(ctx)
	if err != nil {
		return err
	}
	defer database.Put(conn)
	return c.exec(cliCaller(conn))
}

func (c *ClaimCmd) exec(cl *caller) error {
	token := c.Token
	return emitEach(cl.out, c.IDs, func(id string) (any, error) {
		thing, err := db.GetThingByPrefix(cl.conn, id)
		if err != nil {
			return nil, err
		}
		claim, err := cl.claim(thing.ID, token)
		if err != nil {
			return nil, err
		}
		token = claim.Token
		return claim, nil
	})
}
