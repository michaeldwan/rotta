package main

import (
	"io"
	"os"

	"github.com/michaeldwan/things/internal/input"
	"github.com/michaeldwan/things/internal/thingserr"
)

// Payload is a kong mixin for mutation commands. Embedding it gives the
// command --body and --message flags; --body is resolved into Reader before
// Run() is invoked. Reader is nil when no source was supplied; runStream
// uses that to emit a missing-payload error.
type Payload struct {
	Body    string `help:"JSON payload. Sources: literal string, @file, or @- (stdin). stdin is read only when named explicitly. Heredoc piped to @- is the zero-quoting form."`
	Message string `help:"Provenance message recorded on the change row. Required when landing a thing at status done or canceled. Equivalent to a per-line \"message\" field in the payload; supplying both for one operation is an error."`

	Reader io.ReadCloser `kong:"-"`
}

// resolveMessage reconciles the CLI --message flag with a per-line message
// field. Both supplied → error (two sources of truth). Otherwise returns
// whichever is non-empty (or "" if neither).
func (p *Payload) resolveMessage(lineMessage string) (string, error) {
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
// Promoted into every command that embeds Payload.
func (p *Payload) AfterApply() error {
	r, err := input.Resolve(p.Body, os.Stdin)
	if err != nil {
		return err
	}
	p.Reader = r
	return nil
}
