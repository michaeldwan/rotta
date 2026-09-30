// Package prime is the authored home for the agent-instruction prose served
// over MCP and by `things prime`, and for the skills manifest (manifest.json).
// The MCP text is in this directory: the overview the server's instructions
// carry (header.md), the procedure and reference topics (<topic>.md),
// optional per-harness fragments (<topic>.<harness>.md), and the sections that
// say how to call an operation over MCP (surface.mcp.md). `things prime`
// renders a frozen copy of main's earlier text instead, in cli/ (see CLIFS).
// The files are committed source embedded directly into the binary — no build
// step — so the procedure is always current with the binary and reaches every
// harness with no install state. The skill generator reads manifest.json from
// FS.
package prime

import "embed"

//go:embed *.md manifest.json
var FS embed.FS

// Topics is the ordered set of topics the MCP server serves (the prime tool
// and the prompts), each backed by a <topic>.md file in this package. The CLI
// serves CLITopics from its frozen copy instead.
var Topics = []string{"planning", "implementing", "executing", "goal-verification", "delivery-review", "triage", "operating", "reference"}

// Harnesses is the set of named harnesses a topic can be tailored for, via
// `things prime <topic> --harness <harness>`, or over MCP by the harness the
// client's clientInfo names. Two mechanisms tailor a topic: an appended
// <topic>.<harness>.md fragment, and a value substituted into the base topic's
// own sentences. It is the single vocabulary every consumer reads: the
// CLI derives the accepted --harness set from it (prepending the harness-neutral
// empty string), and the skill generator iterates it to emit per-harness
// SKILL.md pointers. One source means a generated pointer can never name a
// harness the CLI would reject.
var Harnesses = []string{"claude-code", "pi"}
