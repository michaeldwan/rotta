package main

import (
	"context"
	"encoding/json"
	"os"

	"github.com/michaeldwan/things/internal/db"
	"github.com/michaeldwan/things/internal/project"
	"github.com/michaeldwan/things/internal/provenance"
	"github.com/michaeldwan/things/internal/thingserr"
)

// CommentCmd captures a comment — the one note primitive. The body carries the
// content (via the standard --body sources); a single positional id homes the
// comment on that thing (stored as comments.thing_id), and zero ids leaves it
// floating in the current project scope. A comment is complete the moment it's
// written, so the payload accepts no status, outcome, message, or subtype —
// those keys are rejected by the strict decode of commentLine below.
type CommentCmd struct {
	IDs []string `arg:"" optional:"" name:"id" help:"Thing ID or prefix to home the comment on (a comment has one home). Omit to leave it floating in scope."`
	Payload
}

// commentLine is the comment payload: a body, an optional title, and a
// free-form property bag. Its field set IS the accept-list — strictDecode
// rejects any other top-level key (status, outcome, subtype, message), giving
// the "zero status reasoning" capture surface for free.
type commentLine struct {
	Title      string                     `json:"title,omitempty"`
	Body       string                     `json:"body,omitempty"`
	Properties map[string]json.RawMessage `json:"properties,omitempty"`
}

func (c *CommentCmd) Run(ctx context.Context, database *db.DB) error {
	conn, err := database.Conn(ctx)
	if err != nil {
		return err
	}
	defer database.Put(conn)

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

	prov := provenance.Detect(provenance.Env{})
	resolved, resolveErr := project.Resolve(project.Env{})

	targetsUsed := false
	return runStream(c.Reader, os.Stdout, "comment", func(enc *json.Encoder, raw []byte) bool {
		var line commentLine
		if err := strictDecode(raw, &line); err != nil {
			return writeLineError(enc, err, raw)
		}

		lineTargets := targets
		if len(targets) > 0 {
			// Positional ids are a singular fast path: they attach to one
			// comment. A bulk stream must carry its own attachments per line
			// (which comment does not yet take) — refuse rather than silently
			// fan one set of ids across many comments.
			if targetsUsed {
				return writeLineError(enc, &thingserr.ValidationError{
					Message: "positional ids supplied with multiple payload lines; pass a single comment body",
				}, raw)
			}
			targetsUsed = true
		}

		tmpParams := db.CreateParams{Title: line.Title, Body: line.Body, Properties: line.Properties}
		if err := stampProvenanceScope(&tmpParams, prov, resolved, resolveErr); err != nil {
			return writeLineError(enc, err, raw)
		}
		commentParams := db.CreateCommentParams{Title: tmpParams.Title, Body: tmpParams.Body, Properties: tmpParams.Properties}
		thing, err := db.CreateComment(conn, commentParams, lineTargets)
		if err != nil {
			return writeLineError(enc, err, raw)
		}
		_ = enc.Encode(thing)
		return false
	})
}
