package main

import (
	"io"
	"os"

	"github.com/michaeldwan/things/internal/input"
)

// Payload is a kong mixin for mutation commands. Embedding it gives the
// command a --body flag whose value is resolved into Reader before Run()
// is invoked. Reader is nil when no source was supplied; runStream uses
// that to emit a missing-payload error.
type Payload struct {
	Body string `help:"JSON payload. Sources: literal string, @file, - (stdin), or piped stdin. Heredoc is the canonical zero-quoting form."`

	Reader io.ReadCloser `kong:"-"`
}

// AfterApply is a kong hook fired after flag parsing and before Run.
// Promoted into every command that embeds Payload.
func (p *Payload) AfterApply() error {
	r, err := input.Resolve(p.Body, os.Stdin, input.IsTerminal(os.Stdin))
	if err != nil {
		return err
	}
	p.Reader = r
	return nil
}
