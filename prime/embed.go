// Package prime is the authored home for the agent-instruction prose served by
// `things prime`: the bare-prime reference (header.md), the per-activity
// procedure topics (<topic>.md), optional per-harness fragments
// (<topic>.<harness>.md), and the skills manifest (manifest.json). The files are
// committed source embedded directly into the binary — no build step — so the
// procedure is always current with the binary and reaches every harness with no
// install state. cmd/things imports FS to serve `things prime`; the skill
// generator reads manifest.json from FS.
package prime

import "embed"

//go:embed *.md manifest.json
var FS embed.FS

// Topics is the ordered set of procedure topics `things prime <topic>` serves,
// each backed by a <topic>.md file in this package. It is the single vocabulary
// both the CLI (to validate --topic) and the skill generator's coupling test (to
// reject a manifest entry pointing at a topic the binary can't serve) read, so a
// topic rename can't leave one side stale.
var Topics = []string{"planning", "implementing", "executing", "goal-verification", "delivery-review", "triage", "operating"}

// Harnesses is the set of named harnesses a topic can be tailored for, via
// `things prime <topic> --harness <harness>`. Two mechanisms tailor a topic: an
// appended <topic>.<harness>.md fragment, and a value substituted into the base
// topic's own sentences. Like Topics, it is the single vocabulary every consumer reads: the
// CLI derives the accepted --harness set from it (prepending the harness-neutral
// empty string), and the skill generator iterates it to emit per-harness
// SKILL.md pointers. One source means a generated pointer can never name a
// harness the CLI would reject.
var Harnesses = []string{"claude-code", "opencode", "pi", "codex"}
