package main

import (
	"context"
	"encoding/json"
	"io"
	"os"
	"strings"

	"github.com/michaeldwan/things/internal/db"
	"github.com/michaeldwan/things/internal/thingserr"
)

type DeleteCmd struct {
	ID      string `arg:"" optional:"" help:"Thing ID or prefix (singular fast path)."`
	Fields  string `help:"Comma-separated dotted paths to project the pre-deletion snapshot, or a named set: all or slim. Default (omitted) is the working view."`
	Cascade bool   `help:"Tombstone the target's eligible open child_of descendants too. Fallback only: it applies to payload lines that omit \"cascade\"; a line that sets \"cascade\" under --cascade errors."`
	Payload
}

// deleteLine carries a per-op cascade as *bool so the invocation-level --cascade
// fallback can tell "line omitted cascade" (nil, fill from the flag) from "line
// set cascade" (non-nil, which errors under --cascade rather than letting
// precedence decide). apply reuses this struct but has no flag fallback.
type deleteLine struct {
	ID      string `json:"id,omitempty"`
	Cascade *bool  `json:"cascade,omitempty"`
}

func (c *DeleteCmd) Run(ctx context.Context, database *db.DB) error {
	conn, err := database.Conn(ctx)
	if err != nil {
		return err
	}
	defer database.Put(conn)

	sel, err := resolveSelector(c.Fields, closureSets)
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
		cascade, err := resolveCascade(c.Cascade, line.Cascade)
		if err != nil {
			return writeLineError(enc, err, raw)
		}

		existing, err := db.GetThingByPrefix(conn, id)
		if err != nil {
			return writeLineError(enc, err, raw)
		}
		thing, outcome, err := db.DeleteThing(conn, existing.ID, cascade)
		if err != nil {
			return writeLineError(enc, err, raw)
		}
		return emitClosureResult(enc, thing, outcome, sel, raw)
	})
}

// resolveCascade reconciles the delete command's --cascade flag with a per-line
// "cascade" field. The flag is a fallback only: it fills a line that omitted
// cascade (line == nil). A line that supplied cascade under --cascade errors
// rather than letting precedence pick a winner — the same "specified twice"
// stance resolveMessage takes. Without the flag, the line's value wins as-is; a
// line that omits cascade with no flag defaults to false.
func resolveCascade(flag bool, line *bool) (bool, error) {
	if flag && line != nil {
		return false, &thingserr.ValidationError{
			Field:   "cascade",
			Message: "cascade specified twice: --cascade flag and payload field",
		}
	}
	if line != nil {
		return *line, nil
	}
	return flag, nil
}
