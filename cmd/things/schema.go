package main

import (
	"fmt"
	"io"
	"os"

	"github.com/michaeldwan/things/internal/schema"
	"github.com/michaeldwan/things/internal/thingserr"
)

// SchemaCmd prints JSON Schema (draft 2020-12) for command payloads and output
// line shapes. No argument prints an index of every command; a command name
// prints that command's input/output schema.
type SchemaCmd struct {
	Command string `arg:"" optional:"" help:"Command to describe. Omit for an index of all."`
}

func (c *SchemaCmd) Run() error {
	return c.exec(os.Stdout)
}

func (c *SchemaCmd) exec(out io.Writer) error {
	enc := newJSONEncoder(out)
	enc.SetIndent("", "  ")

	if c.Command == "" {
		return enc.Encode(schema.Index())
	}
	cmd, ok := schema.For(c.Command)
	if !ok {
		return &thingserr.ValidationError{
			Field:   "command",
			Message: fmt.Sprintf("no schema for %q (known: %s)", c.Command, oxfordOrCmds(schema.Names())),
		}
	}
	return enc.Encode(cmd)
}

func oxfordOrCmds(items []string) string {
	switch len(items) {
	case 0:
		return ""
	case 1:
		return items[0]
	}
	out := ""
	for i, s := range items {
		switch {
		case i == 0:
			out = s
		case i == len(items)-1:
			out += ", or " + s
		default:
			out += ", " + s
		}
	}
	return out
}
