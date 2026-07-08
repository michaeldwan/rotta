package main

import (
	"context"
	"encoding/json"
	"os"

	"github.com/michaeldwan/things/internal/db"
	"github.com/michaeldwan/things/internal/thingserr"
)

// CommentCmd captures a comment — the one note primitive. The body carries the
// content (via the standard --body sources); a single positional id homes the
// comment on that thing (stored as comments.thing_id). A comment must have a
// home — its scope is the owning thing's, derived on read. A comment is complete
// the moment it's written, so the payload accepts no status, outcome, message,
// or subtype — those keys are rejected by the strict decode of commentLine below.
type CommentCmd struct {
	IDs    []string `arg:"" name:"id" help:"Thing ID or prefix to home the comment on (a comment has exactly one home)."`
	Fields string   `help:"Comma-separated dotted paths to project the comment, or a named set: all or slim. Default (omitted) is the trimmed comment default."`
	Payload
}

// commentLine is the comment payload: a body and an optional title. Its field
// set IS the accept-list — strictDecode rejects any other top-level key (status,
// outcome, subtype, message, properties), giving the "zero status reasoning"
// capture surface for free. A comment stores no scope; its scope is the owning
// thing's, derived on read.
type commentLine struct {
	Title string        `json:"title,omitempty"`
	Body  db.ProseField `json:"body"`
}

func (c *CommentCmd) Run(ctx context.Context, database *db.DB) error {
	conn, err := database.Conn(ctx)
	if err != nil {
		return err
	}
	defer database.Put(conn)

	sel, err := resolveSelector(c.Fields, commentSets)
	if err != nil {
		return err
	}

	// Resolve positional targets to full ids once, before the stream — a bad
	// prefix should fail the whole call, not stream a per-line envelope. Dedup
	// resolved ids: two prefixes can name the same thing (`01ab 01abcd`), and
	// that is one home, not two — CreateComment rejects two *distinct* homes.
	targets := make([]string, 0, len(c.IDs))
	seen := make(map[string]bool, len(c.IDs))
	for _, raw := range c.IDs {
		t, err := db.GetThingByPrefix(conn, raw)
		if err != nil {
			return err
		}
		if seen[t.ID] {
			continue
		}
		seen[t.ID] = true
		targets = append(targets, t.ID)
	}

	targetsUsed := false
	return runStream(c.Reader, os.Stdout, "comment", func(enc *json.Encoder, raw []byte) bool {
		var line commentLine
		if err := validateRawThenStrictDecode("comment", raw, &line); err != nil {
			return writeLineError(enc, err, raw)
		}
		if err := db.ResolveProse("body", &line.Body); err != nil {
			return writeLineError(enc, err, raw)
		}

		// Positional ids are a singular fast path: they home one comment. A bulk
		// stream must carry its own home per line (which comment does not yet
		// take) — refuse rather than silently fan one home across many comments.
		if targetsUsed {
			return writeLineError(enc, &thingserr.ValidationError{
				Message: "positional ids supplied with multiple payload lines; pass a single comment body",
			}, raw)
		}
		targetsUsed = true

		commentParams := db.CreateCommentParams{Title: line.Title, Body: line.Body.Literal()}
		comment, err := db.CreateComment(conn, commentParams, targets)
		if err != nil {
			return writeLineError(enc, err, raw)
		}
		return emitProjected(enc, comment, sel, raw)
	})
}
