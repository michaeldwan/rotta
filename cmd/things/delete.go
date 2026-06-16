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
	ID string `arg:"" optional:"" help:"Thing ID or prefix (singular fast path)."`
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

	// `things delete <id>` is complete from the positional id alone — no payload
	// needed. When an id is given and no --body was passed, drive one delete from
	// the id and ignore stdin. Keying off reader == nil would miss the common
	// non-TTY case: with no --body and a piped (even empty) stdin, input.Resolve
	// returns a non-nil reader over stdin, so a bare `things delete <id>` in a
	// script or agent shell would otherwise read zero lines and error. Bulk
	// delete (no positional id) still flows through stdin as NDJSON.
	reader := c.Reader
	if c.ID != "" && c.Body == "" {
		if reader != nil {
			reader.Close()
		}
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
		_ = enc.Encode(thing)
		return false
	})
}
