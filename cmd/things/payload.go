package main

import (
	"io"
	"os"

	"github.com/michaeldwan/things/internal/input"
	"github.com/michaeldwan/things/internal/thingserr"
)

// Payload is a kong mixin for mutation commands. Embedding it gives the
// command a --body flag; --body is resolved into Reader before Run() is
// invoked. Reader is nil when no source was supplied; runStream uses that
// to emit a missing-payload error. Commands that also narrate a status
// transition embed MessagePayload, which adds --message.
type Payload struct {
	Body string `help:"JSON payload. Sources: literal string, @file, or @- (stdin). stdin is read only when named explicitly. Heredoc piped to @- is the zero-quoting form. Distinct per-field {\"@file\":\"path\"} refs are accepted on prose fields."`

	Reader io.ReadCloser `kong:"-"`
}

// MessagePayload is the Payload mixin plus a --message flag, for commands
// (new, update) that narrate a status transition. Edge commands (link,
// unlink) embed the body-only Payload, so --message never appears in their
// --help and Kong rejects it.
type MessagePayload struct {
	Payload
	Message string `help:"Narration for the operation. On a status transition it routes to a comment homed on the thing. Required when landing a thing at status done or canceled. Equivalent to a per-line \"message\" field in the payload; supplying both for one operation is an error."`
}

// resolveMessage reconciles the CLI --message flag with a per-line message
// field. Both supplied → error (two sources of truth). Otherwise returns
// whichever is non-empty (or "" if neither).
func (p *MessagePayload) resolveMessage(lineMessage string) (string, error) {
	if p.Message != "" && lineMessage != "" {
		return "", &thingserr.ValidationError{
			Field:   "message",
			Message: "message specified twice: --message flag and payload field",
		}
	}
	if p.Message != "" {
		return p.Message, nil
	}
	return lineMessage, nil
}

// AfterApply is a kong hook fired after flag parsing and before Run.
// Promoted into every command that embeds Payload, directly (link, unlink,
// apply) or via MessagePayload (new, update).
func (p *Payload) AfterApply() error {
	r, err := input.Resolve(p.Body, os.Stdin)
	if err != nil {
		return err
	}
	p.Reader = r
	return nil
}
