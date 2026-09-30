package prime

import (
	"embed"
	"io/fs"
)

// The CLI's prime text: a frozen copy of the header, topics, and harness
// fragments as main rendered them at 056b89a, before the prime rewrite for
// MCP. `things prime` renders this copy, so a project still on the Claude Code
// plugin or the pi extension, which run `things prime` at session start, reads
// what it read before the MCP server landed. Don't edit it: prime changes go
// to the MCP text in this directory. The copy is deleted when the CLI's agent
// commands are removed.

//go:embed cli/*.md
var cliFiles embed.FS

// CLIFS holds the CLI's frozen copy: header.md, <topic>.md for each of
// CLITopics, and the <topic>.<harness>.md fragments.
var CLIFS = mustSub(cliFiles, "cli")

// CLITopics is the ordered set of topics `things prime <topic>` serves from
// CLIFS, as main listed them. It has no `reference`: that topic is part of the
// MCP text.
var CLITopics = []string{"planning", "implementing", "executing", "goal-verification", "delivery-review", "triage", "operating"}

func mustSub(fsys fs.FS, dir string) fs.FS {
	sub, err := fs.Sub(fsys, dir)
	if err != nil {
		panic(err)
	}
	return sub
}
