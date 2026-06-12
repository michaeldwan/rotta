package main

import (
	"encoding/json"
	"fmt"

	"github.com/michaeldwan/things/internal/project"
	"github.com/michaeldwan/things/internal/provenance"
)

type PrimeCmd struct{}

const primeHeader = `things — a structured task system for agents and humans.

Commands:
  things new    --body '{"title": "...", "type": "work", "body": "...", "status": "observed", "properties": {...}}'
  things show   <id> [--fields id,title,...|all]
  things list   [--filter '{"status": ["planned"], "properties": {...}}'] [--fields ...] [--project <id> | --all-projects]
  things update <id> --body '{"title": "...", "status": "done", ...}'
  things link   <source> <target> --body '{"type": "child_of"}'
  things unlink <source> <target> --body '{"type": "child_of"}'
  things apply  --body '<op-tagged NDJSON>'   (one transaction, $ref handles)
  things tree   <id> [--depth N] [--fields ...] [--project <id> | --all-projects]
  things ready  [--scope <id>] [--fields ...] [--project <id> | --all-projects]
  things log    <id> [--fields ...]
  things facets [<key>]
  things schema [<command>]   (JSON Schema for inputs/outputs; no arg = index of all)

Input on mutations (new, update, link, unlink, apply) — pick one source:
  --body '{json literal}'       inline
  --body @/path/to/payload.json file
  --body -                      stdin
  (no flag) + piped stdin       implicit stdin
  heredoc                       the zero-quoting form (see below)

Heredoc (canonical for bodies with quotes, backslashes, newlines):
  things new <<'JSON'
  {"title": "...", "body": "...\\nmulti-line is fine"}
  JSON

NDJSON wire format on mutations:
  - stdin is NDJSON: one JSON object per line. No top-level arrays.
  - stdout is NDJSON: N input lines → N output lines, positionally aligned.
  - per-line failure → {"error":"...", "code":"...", "input":{...}} on that line;
    other lines still process. Process exits non-zero if any line errored.

Singular fast path:
  - things update <id> --body '{...}' — positional id applies to the single line.
  - For multi-line bulk on update/link/unlink, put id (or source/target) in each payload line.
  - Both supplied (positional + in payload) → error, even if the values match.

things apply (transactional batch with local refs):
  - One call runs many op-tagged lines in a single all-or-nothing transaction.
    Each line is {"op":"new"|"update"|"link"|"unlink", ...payload}, where the
    payload is exactly what the matching command takes (new→title/type/...,
    update→id/status/..., link/unlink→source/target/type/...).
  - A 'new' line may declare "ref":"$name"; any LATER line uses $name anywhere
    an id is accepted (update id, link/unlink source/target). Refs are
    forward-only — using one before its 'new', or one never declared, errors and
    names the op. Edges are link ops; 'new' payloads carry no inline edge fields.
  - This is the one-call form of "file a plan + children + edges": no manual ID
    capture between calls. A plan, its children, and their child_of/blocks edges
    land together or not at all.
  - Output is NDJSON aligned 1:1 with input ops (real ids substituted). A failing
    op rolls back the whole batch, exits non-zero, and names the failing op.
    Per-op "message" fields apply; there is no batch-level --message flag.
      things apply --body '{"op":"new","ref":"$p","title":"plan","type":"work","subtype":"plan"}
      {"op":"new","ref":"$c","title":"step 1","type":"work","status":"planned","outcome":"done when X"}
      {"op":"link","source":"$c","target":"$p","type":"child_of"}'

Provenance message:
  - Default form: include "message" in the payload (peer of title/status/etc.):
      things update <id> --body '{"status":"done","message":"shipped"}'
  - --message "..." is an invocation-level fallback that applies to every
    operation in the call. Useful for bulk NDJSON where one reason covers
    many lines. Per-line "message" wins when present.
  - Required when landing a thing at status done or canceled — applies to
    both transitions (update) and direct creates at terminal status.
  - Supplying both --message and a payload "message" field for one operation
    is an error (two sources of truth).
  - Optional otherwise — link/unlink and non-terminal updates accept it but
    don't require it.

Conventions:
  - List output is NDJSON, one thing per line.
  - Types (top-level "type" on the thing, compiled enum). Behavior comes from
    status and edges, never from type:
      work       — the thing-to-be-done: issues, plans, tasks, milestones, and
                   questions are all work. Carries status, outcome, conditions,
                   edges. A plan is just work with children: its body inherits
                   to descendants via child_of ('show' surfaces it as
                   inherited_context). The free-form "subtype" is a reading aid
                   (see below).
      decision   — an explicit choice that constrains forward action. A record:
                   created at status=done, the body is the record.
      commentary — wins, friction, observations about process. A record; never
                   work, never picked up.
    Type is required at create as a top-level field; a "type" inside
    "properties" is rejected. Canonical form:
      things new --body '{"title":"...","type":"work"}'
    The old issue|plan|task|note vocabulary is gone; supplying one errors with a
    migration hint.
  - Edge types: child_of, contributes_to, blocks, duplicate_of, supersedes,
    relates_to, addresses.
    addresses goes source→target (e.g. a plan addresses an issue); the incoming
    view on the target surfaces under the key 'addressed_by'. Use addresses
    for the motivation→implementation link (issue ← plan); use supersedes for
    true replacement (this thing replaces that thing).
    contributes_to goes source→target (e.g. a task contributes to a milestone);
    the incoming view on the target surfaces under the key 'contributors'. The
    container's effective_status rolls up from its contributors (done_eligible);
    landing the container never closes the contributors.
  - Statuses carry the progression: observed → planned → active → submitted →
    done | canceled.
      observed  — noticed, no commitment. Evidence (work that never declares an
                  outcome) stays here forever and never becomes pickable.
      planned   — outcome declared; the observed→planned step is planning.
      active    — claimed, in flight.
      submitted — doer believes the work is complete against the stated outcome
                  and is asking for confirmation.
      done      — confirmer accepts (terminal, message required).
      canceled  — closed without landing (terminal, message required).
  - Outcome gate: advancing to planned, active, or submitted requires a
    non-empty top-level "outcome". Creating or transitioning into one of those
    without an outcome fails loudly. observed needs none.
  - Use child_of to make work a real part of a plan; use relates_to for tangential discoveries that should not inherit plan context.
  - Unknown top-level JSON keys are rejected. Typos like {"tite":"x"} or {"priorty":"high"} fail loudly instead of being silently dropped. (Property keys inside "properties" are free-form.)
  - Titles must not contain control characters (tabs, newlines, null bytes, etc.). Bodies are unrestricted.

Subtype (free-form reading aid on work):
  - 'subtype' is an optional top-level field on type=work — a label like
    issue, plan, bug, idea, milestone, or question. It has zero system
    behavior (it's a reading aid; behavior comes from status and edges), so any
    non-blank string is accepted — no allowlist.
  - decision and commentary are records: their identity is the top-level type,
    so they carry no subtype. Supplying one on a record — or supplying 'kind'
    via properties on any type — is rejected.

Records (decision, commentary):
  - Records describe a choice or a state of the world; they are complete the
    moment they're written, so they live outside the status progression:
    created at status=done (canceled is available for retraction), they carry
    no outcome and never appear in ready.
  - No message required at create — the body IS the record (the terminal-message
    rule applies only to type=work). A question, by contrast, is work: file it
    as type=work subtype=question; its openness blocks its parent's readiness.
  - Records live alongside work, linked via addresses / child_of / relates_to,
    and surface in 'things log <id>'. Skill-layer expectation: a decision links
    to what it constrains; commentary may float free in its scope.
  - Record a decision (no message needed):
      things new --body '{"title":"...","type":"decision"}'
  - Capture commentary:
      things new --body '{"title":"...","type":"commentary","body":"..."}'

things ready:
  - Returns the actionable frontier: every thing whose own effective_status is
    'ready'. No roots roll-up — a parent with an open child is not pickable, so
    its actionable children surface directly; the parent joins the frontier only
    once its children land. Records (decision, commentary) never appear (created
    done); answered questions don't either, while unanswered questions do once
    planned/active (real unresolved work).
  - 'unblocks' per row counts downstream things that would become ready once
    this one lands.

effective_status (derived field on show/list output):
  - ready        — actionable (status planned|active) with an outcome, no
                   unfinished blocks predecessor, no open child, not a
                   done-eligible container.
  - blocked      — actionable but held open: an unfinished 'blocks' predecessor
                   OR an open child_of child (unfinished decomposition).
                   addresses edges do NOT contribute.
  - done_eligible — a container with ≥1 contributes_to contributor, all terminal.
                   A human lands it; it is not pickable work.
  - addressed    — evidence (outcome-less work) whose addressing work has all
                   landed done (canceled addressers don't count toward closure).
  - otherwise mirrors the raw status (observed, submitted, done, canceled).

Audit log:
  - Every create/update/link/unlink writes a row to a 'changes' table in the
    same transaction as the mutation.
  - 'things log <id>' returns a chronological NDJSON merge of:
      * change events on the target (kind="change")
      * linked records — decision / commentary things linked via addresses,
        child_of, or relates_to to the target (kind="note")
    Default fields are compact; '--fields all' includes diff/context bodies.

Facets (declared spine properties):
  - 'things facets'        — list declared facets.
  - 'things facets <key>'  — distribution of values for one facet, plus an
    unset bucket (value=null) for things missing that key.
  - Default declared facets: scope (multi-value, auto-populated from
    provenance), priority, area. (type and subtype are top-level columns,
    not properties — filter them via the top-level fields below.)

Projects (query-time boundary):
  - A project is not a row — it is the multi-value 'scope' facet. The active
    project is resolved in order: $THINGS_PROJECT → a .things.toml with
    project = "..." found walking up from cwd → the normalized git origin
    remote (ssh/https/scp forms of one repo resolve identically). If none
    resolve, queries fail loudly — never guessing a boundary.
  - list / ready / tree default-filter to the resolved project; new stamps it
    into the created thing's scope. The current resolution is shown in this
    block's 'project:' line.
  - --project <id> selects a different project for that one query (a remote in
    any form or a canonical id); --all-projects drops the boundary entirely.
    These are mutually exclusive. This axis is distinct from ready's --scope,
    which narrows to a thing's descendants within the active project — they
    compose.
  - tree guards on the root: it refuses a root outside the active project
    unless you pass --project/--all-projects.

Filtering:
  - list: defaults to the live set {observed, planned, active, submitted} when no --filter is given. Pass {"status":["observed","planned","active","submitted","done","canceled"]} to see all, including terminal.
  - Property filters accept a single value or an array (any-of): {"properties":{"priority":["high","critical"]}}.
  - Top-level type and subtype filter through dedicated fields: {"type":["work"]}, {"subtype":["question"]}. Both accept a single value or array.

Defaults:
  - new: status defaults to "observed" if omitted. Can be set explicitly.
  - tree: --depth N shows N levels of children below the root. --depth 0 (default) is unlimited.
  - list / ready / tree: output is compact by default (id, title, status, a few
    high-signal properties, plus unblocks on ready and children on tree). No
    body, no edge maps, no timestamps. Use --fields to opt in.

Output projection (--fields):
  - Comma-separated dotted paths. Replace the default selection.
    --fields id,title,properties.priority,unblocks
  - --fields all returns the full thing shape (body, all properties, edges,
    timestamps). Use this when you'd reach for jq to expand the output.
  - Unknown top-level fields error explicitly. Missing values (e.g. a property
    a particular thing doesn't have) are silently omitted.
  - show defaults to --fields all; --fields slims it down.

Update semantics:
  - title, body, status: replace (omit to leave unchanged).
  - properties: merge. Set a key to null to delete it.

Conventional properties (free-form, not enforced):
  - priority: critical, high, medium, low
  - area:     freeform string; declared as a facet (see 'things facets').
  - seq:      integer, controls ordering among siblings in tree/ready

`

func (c *PrimeCmd) Run() error {
	fmt.Print(primeHeader)
	props := provenance.Detect(provenance.Env{})
	fmt.Println("Current context:")
	fmt.Printf("  project:    %s\n", resolvedProjectLine())
	fmt.Printf("  cwd:        %s\n", strOrDash(props["cwd"]))
	fmt.Printf("  git_remote: %s\n", strOrDash(props["git_remote"]))
	fmt.Printf("  worktree:   %s\n", strOrDash(props["worktree"]))
	fmt.Printf("  actor:      %s\n", strOrDash(props["created_by"]))
	return nil
}

// resolvedProjectLine renders the active project boundary for the prime
// context block: the resolved id and how it was found, or the loud-failure
// hint when nothing resolves (so the agent knows queries will error until a
// project is configured).
func resolvedProjectLine() string {
	r, err := project.Resolve(project.Env{})
	if err != nil {
		return "UNRESOLVED — set THINGS_PROJECT, add a .things.toml, or run in a repo with an origin remote"
	}
	return fmt.Sprintf("%s (via %s)", r.Project, r.Source)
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
