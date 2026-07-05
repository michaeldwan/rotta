package main

import (
	"context"
	"encoding/json"
	"io"
	"os"
	"strings"

	"github.com/michaeldwan/things/internal/db"
)

type DeleteCmd struct {
	ID     string `arg:"" optional:"" help:"Thing ID or prefix (singular fast path)."`
	Fields string `help:"Comma-separated dotted paths to project the pre-deletion snapshot, or a named set: all or slim. Default (omitted) is the working view."`
	Payload
}

type deleteLine struct {
	ID string `json:"id,omitempty"`
}

func (c *DeleteCmd) Run(ctx context.Context, database *db.DB) error {
	conn, err := database.Conn(ctx)
	if err != nil {
		return err
	}
	defer database.Put(conn)

	sel, err := resolveSelector(c.Fields, mutationSets)
	if err != nil {
		return err
	}

	// `things delete <id>` is complete from the positional id alone — no payload
	// needed. When an id is given and no --body was passed, drive one delete from
	// the id. c.Reader is nil here: AfterApply only sets it from --body, and with
	// no --body input.Resolve returns no reader. Bulk delete (no positional id)
	// reads NDJSON from stdin via an explicit `--body @-` (or -).
	reader := c.Reader
	if c.ID != "" && c.Body == "" {
		reader = io.NopCloser(strings.NewReader("{}"))
	}

	positionalUsed := false
	return runStream(reader, os.Stdout, "delete", func(enc *json.Encoder, raw []byte) bool {
		var line deleteLine
		if err := strictDecode(raw, &line); err != nil {
			return writeLineError(enc, err, raw)
		}

		id, err := resolveSingularID(c.ID, line.ID, &positionalUsed, "id")
		if err != nil {
			return writeLineError(enc, err, raw)
		}

		existing, err := db.GetThingByPrefix(conn, id)
		if err != nil {
			return writeLineError(enc, err, raw)
		}
		thing, err := db.DeleteThing(conn, existing.ID)
		if err != nil {
			return writeLineError(enc, err, raw)
		}
		return emitProjected(enc, thing, sel, raw)
	})
}
