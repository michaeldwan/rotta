package main

import (
	"encoding/json"
	"fmt"

	"github.com/michaeldwan/things/internal/provenance"
)

type PrimeCmd struct{}

const primeHeader = `things — a structured task system for agents and humans.

Commands:
  things new --json '{"title": "...", "body": "...", "status": "open", "properties": {...}}'
  things show <id>
  things list [--json '{"status": ["open"], "properties": {...}}']
  things update <id> --json '{"title": "...", "status": "done", ...}'
  things link <source> <target> --json '{"type": "child_of"}'
  things unlink <source> <target> --json '{"type": "child_of"}'
  things tree <id> [--depth N]
  things ready [--scope <id>]

Conventions:
  - All mutations take JSON via --json. Positional args are IDs (full or shortest unique prefix).
  - List output is NDJSON, one thing per line.
  - Edge types: child_of, blocks, duplicate_of, supersedes, relates_to.
  - Statuses: open, active, done, canceled.
  - Property type:"plan" marks a thing as a plan. Its body inherits to descendants via child_of; 'show' surfaces it as inherited_context.
  - Use child_of to make work a real part of a plan; use relates_to for tangential discoveries that should not inherit plan context.
  - Unknown top-level JSON keys are rejected. Typos like {"tite":"x"} or {"priorty":"high"} fail loudly instead of being silently dropped. (Property keys inside "properties" are free-form.)
  - Titles must not contain control characters (tabs, newlines, null bytes, etc.). Bodies are unrestricted.

Filtering:
  - list: filters to status=open when no --json is given. Pass {"status":["open","active","done","canceled"]} to see all.
  - Property filters accept a single value or an array (any-of): {"properties":{"type":["task","bug"]}}.

Filtering:
  - list: filters to status=open when no --json is given. Pass {"status":["open","active","done","canceled"]} to see all.
  - Property filters accept a single value or an array (any-of): {"properties":{"type":["task","bug"]}}.

Defaults:
  - new: status defaults to "open" if omitted. Can be set explicitly.
  - tree: --depth N shows N levels of children below the root. --depth 0 (default) is unlimited.

Update semantics:
  - title, body, status: replace (omit to leave unchanged).
  - properties: merge. Set a key to null to delete it.

Conventional properties (free-form, not enforced):
  - type: plan, task, bug, feature
  - priority: critical, high, medium, low
  - seq: integer, controls ordering among siblings in tree/ready

`

func (c *PrimeCmd) Run() error {
	fmt.Print(primeHeader)
	props := provenance.Detect(provenance.Env{})
	fmt.Println("Current context:")
	fmt.Printf("  cwd:        %s\n", strOrDash(props["cwd"]))
	fmt.Printf("  git_remote: %s\n", strOrDash(props["git_remote"]))
	fmt.Printf("  worktree:   %s\n", strOrDash(props["worktree"]))
	fmt.Printf("  actor:      %s\n", strOrDash(props["created_by"]))
	return nil
}

func strOrDash(raw json.RawMessage) string {
	if len(raw) == 0 {
		return "-"
	}
	var s string
	if err := json.Unmarshal(raw, &s); err != nil || s == "" {
		return "-"
	}
	return s
}
