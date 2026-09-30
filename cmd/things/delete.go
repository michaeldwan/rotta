package main

import (
	"context"
	"encoding/json"
	"io"
	"strings"

	"github.com/michaeldwan/things/internal/db"
	"github.com/michaeldwan/things/internal/opline"
)

type DeleteCmd struct {
	ID     string `arg:"" optional:"" help:"Thing ID or prefix (singular fast path)."`
	Fields string `help:"Comma-separated dotted paths to project the pre-deletion snapshot, or a named set: all or slim. Default (omitted) is the working view."`
	Payload
}

// deleteLine is opline.DeleteLine: carries just the target id (a delete
// cascades by default over the exclusively-owned child_of subtree, so there
// is nothing else to opt into). The wire shape lives in opline (not here,
// package main) so internal/schema can reflect the same type this decodes
// into.
type deleteLine = opline.DeleteLine

func (c *DeleteCmd) Run(ctx context.Context, database *db.DB) error {
	conn, err := database.Conn(ctx)
	if err != nil {
		return err
	}
	defer database.Put(conn)
	return c.exec(cliCaller(conn))
}

func (c *DeleteCmd) exec(cl *caller) error {
	sel, err := resolveSelector(c.Fields, mutationSets)
	if err != nil {
		return err
	}
	sels := applySelectors{thing: sel}
	a := cl.applier()

	// `things delete <id>` is complete from the positional id alone — no payload
	// needed. When an id is given and no --body was passed, drive one delete from
	// the id. c.Reader is nil here: AfterApply only sets it from --body, and with
	// no --body input.Resolve returns no reader. Bulk delete (no positional id)
	// reads JSON Lines from stdin via an explicit `--body @-` (or -).
	reader := c.Reader
	if c.ID != "" && c.Body == "" {
		reader = io.NopCloser(strings.NewReader("{}"))
	}

	positionalUsed := false
	return runStream(reader, cl.out, "delete", func(enc *json.Encoder, raw []byte) bool {
		var line deleteLine
		if err := validateRawThenStrictDecode("delete", raw, &line); err != nil {
			return writeLineError(enc, err, raw)
		}

		// Reconcile the positional id against the payload before the engine takes
		// over; the tombstone + cascade is the engine's (applyDelete).
		id, err := resolveSingularID(c.ID, line.ID, &positionalUsed, "id")
		if err != nil {
			return writeLineError(enc, err, raw)
		}
		line.ID = id

		res, err := a.applyDelete(applyDeleteOp{DeleteLine: line})
		if err != nil {
			return writeLineError(enc, err, raw)
		}
		return emitOpResult(enc, res, sels, raw)
	})
}
