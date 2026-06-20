package main

import (
	"embed"
	"encoding/json"
	"fmt"
	"slices"
	"strings"

	"github.com/michaeldwan/things/internal/project"
	"github.com/michaeldwan/things/internal/provenance"
	"github.com/michaeldwan/things/internal/thingserr"
)

// topicFiles holds the per-activity procedure topics served by
// `things prime <topic>`. They are embedded at build time so the procedure is
// always current with the binary, reaches every harness, and needs no install
// state. topicOrder fixes the index ordering; the bare-prime topic line and the
// unknown-topic error both read from it.
//
//go:embed topics/*.md
var topicFiles embed.FS

var topicOrder = []string{"planning", "working", "verifying", "triage", "start-project"}

type PrimeCmd struct {
	Topic string `arg:"" optional:"" help:"Procedure topic to print. Omit for the model + context."`
}

const primeHeader = `things — a structured task system for agents and humans.

Commands:
  things new    --body '{"title": "...", "body": "...", "status": "observed", "properties": {...}}'  (creates work)
  things comment [<id>] --body '{"body": "..."}'   (a note; homes on the id, or floats if omitted)
  things show   <id> [--fields id,title,...|all]
  things list   [--filter '{"status": ["planned"], "properties": {...}}'] [--fields ...] [--project <id> | --all-projects]
  things update <id> --body '{"title": "...", "status": "done", ...}'
  things delete <id>   (tombstone the thing + rows it owns; distinct from status:canceled)
  things link   <source> <target> --body '{"type": "child_of"}'
  things unlink <source> <target> --body '{"type": "child_of"}'
  things apply  --body '<op-tagged NDJSON>'   (one transaction, $ref handles)
  things tree   <id> [--depth N] [--fields ...] [--project <id> | --all-projects]
  things ready  [--scope <id>] [--fields ...] [--project <id> | --all-projects]
  things log    <id> [--fields ...]
  things facets [<key>]
  things schema [<command>]   (JSON Schema for inputs/outputs; no arg = index of all)

Input on mutations (new, comment, update, link, unlink, apply) — choose a --body source:
  '{json}' inline · @/path/to.json file · @- stdin
  stdin is read only when named explicitly (@-); a literal --body always wins and
  never inspects stdin, so an agent shell's empty stdin pipe can't trip a collision.
  Heredoc piped to @- is the zero-quoting form for bodies with quotes/backslashes/newlines:
    things new --body @- <<'JSON'
    {"title": "...", "body": "...\\nmulti-line is fine"}
    JSON

NDJSON wire format (new, comment, update, link, unlink):
  - stdin and stdout are NDJSON — one JSON object per line, no top-level arrays.
    N input lines → N output lines, positionally aligned. A per-line failure is
    {"error":...,"code":...,"input":{...}} on that line; others still process;
    the process exits non-zero if any line errored.
  - Singular fast path: a positional id (update) or source/target (link/unlink)
    applies to a single payload line. Supplying both positional and in-payload
    is an error. For multi-line bulk, put the id(s) in each payload line.

things apply — one transaction, the one-call "plan + children + edges" form:
  - Each line is {"op":"new"|"update"|"link"|"unlink", ...payload}, the payload
    being exactly what that command takes. A 'new' may declare "ref":"$name";
    any LATER line uses $name wherever an id is accepted. Refs are forward-only.
    Edges are link ops; 'new' carries no inline edge fields.
  - All-or-nothing: a failing op rolls back the whole batch, exits non-zero, and
    names it. Output is NDJSON aligned 1:1 with input (real ids substituted).
      things apply --body '{"op":"new","ref":"$p","title":"plan","type":"work","subtype":"plan"}
      {"op":"new","ref":"$c","title":"step 1","type":"work","status":"planned","outcome":"done when X"}
      {"op":"link","source":"$c","target":"$p","type":"child_of"}'

THE MODEL — two nouns; behavior comes from status and edges, never from a type tag.
  work    — the thing-to-be-done. Issues, plans, tasks, milestones, and
            questions are all work, distinguished only by the free-form
            "subtype" reading aid (any non-blank string; zero behavior). A plan
            is just work with children whose body inherits to descendants via
            child_of ('show' surfaces it as inherited_context).
  comment — a note, one call: 'things comment [<id>]'. The body is the
            content; it lives in a standalone comments table with a single home
            (the id, looked up by thing_id; no id = floating in scope), takes no
            status/outcome/subtype. A comment is an utterance
            ABOUT a thing — attributed, append-only — versus the body, which is
            what the thing IS; reach for it rather than bolting a dated, signed
            section into a body. Use it for context or a stated decision ("use
            the 3 test files in X"; "Decision: one table"). 'show' surfaces a
            thing's OWN comments under comments[] (each with provenance:
            created_at/created_by/session) and an ancestor's under
            inherited_context — how guidance reaches whoever picks up the work.

  "Observation" splits two ways — say which before filing: a maybe-actionable
  noticing about the ARTIFACT is work at status=observed ("the sink is in the
  wrong place"); a noticing about your own PROCESS is a comment ("I wasted four
  turns before realizing the sink moved"). Artifact → work; process → comment. A
  question is work: type=work subtype=question, its openness blocks its parent's
  readiness.

Status carries the progression (work only):
  observed → planned → active → submitted → done | canceled
    observed  — noticed, no commitment. The default when new omits status.
    planned   — outcome declared; the observed→planned step IS planning.
    active    — claimed, in flight.
    submitted — doer believes it's done against the outcome, asking to confirm.
    done      — confirmer accepts (terminal).
    canceled  — closed without landing (terminal).
  "outcome" is the end state the work delivers — its value, stated as something
  true once it lands, not the activity of getting there. "conditions" are the test
  of that outcome: the criteria that prove the end state landed, and they must be
  sufficient — all green has to mean the value is real. Together they are the
  TARGET, fixed at planning; the path that reaches them (the decomposition, the
  route) is free to reroute in flight. Changing the target is re-planning, not routing.
  Two tool-enforced gates, nothing else: a non-empty top-level "outcome" to
  reach planned/active/submitted; a "message" to land at done/canceled (work
  only — on both update transitions and direct creates at terminal status).
  "conditions" is optional and scales with size.

  Done is a fresh-eyes gate, not a human gate: work lands done only once its
  conditions are walked against the artifact and each holds — by fresh eyes (a
  subagent or separate session, never the context that did the work), and that
  walk IS the done message. The conditions are the contract — grade against them,
  not the route: the plan was free to reroute, so an unexpected implementation that
  meets them still passes; bounce a failed condition, not a different choice. A human-only condition (e.g. approval) halts it and
  engages the user; otherwise the loop never blocks on human attention, which
  owns direction-setting alone. Handoff is a pointer — a branch and an id: the
  done/submitted message tells the story, the thing carries the context the next
  agent needs; if a handoff needs explaining prose, the thing is defective.

  Evidence is work that never declares an outcome: a bug report or observation
  that motivates work without committing anyone. It can't reach planned, so it
  never appears in ready — no flag, the outcome gate does it. It closes when all
  work addressing it lands done; stale evidence dies by manual cancel.

Edges (source→target): child_of (decomposition; body inherits), contributes_to
  (grouping toward a container; surfaces on target as 'contributors'; landing
  the container never closes contributors), blocks (sequencing), addresses
  (motivation→implementation, e.g. plan addresses issue; surfaces as
  'addressed_by'), supersedes (true replacement), duplicate_of, relates_to
  (tangential — no context inheritance).

effective_status (derived, on show/list/ready):
  ready         — work, planned|active, has outcome, no unfinished blocks
                  predecessor, no open child, not a done-eligible container.
  blocked       — held open by an unfinished blocks predecessor OR an open
                  child_of child. addresses edges do NOT block.
  done_eligible — a planned|active container, ≥1 contributor, all terminal. A
                  human lands it.
  addressed     — evidence whose addressing work all landed done.
  else mirrors raw status (observed, submitted, done, canceled).

things ready — the actionable frontier: every thing whose own effective_status
  is 'ready'. No roll-up: a parent with an open child surfaces the children, and
  joins only once they land. Comments and answered questions never appear;
  unanswered questions do. 'unblocks' counts what each row would free if landed.

Projects (query-time boundary; a project is the multi-value 'scope' facet, not a
  row). Resolved in order: $THINGS_PROJECT → a .things.toml (project = "...")
  walking up from cwd → the normalized git origin remote. None resolve → queries
  fail loudly. list/ready/tree default-filter to it and new stamps it into
  scope; the 'project:' line below shows the current resolution. --project <id>
  retargets one query; --all-projects drops the boundary (mutually exclusive).
  Distinct from ready's --scope, which narrows to a thing's descendants.

Querying:
  - list defaults to the live set {observed,planned,active,submitted}; pass an
    explicit "status" array to include terminal. Filter shape:
    {"status":[...], "type":[...], "subtype":[...], "properties":{"priority":["high"]}}.
    type/subtype are top-level columns; property values take a single value or
    any-of array.
  - --fields: comma-separated dotted paths replacing the default selection
    (--fields id,title,properties.priority,unblocks); --fields all is the full
    shape. list/ready/tree are compact by default; show defaults to all.
  - tree: --depth N (0=unlimited); refuses a root outside the active project
    unless --project/--all-projects. --fields narrows per-node fields only; the
    children subtree is always rendered, so a field list can't flatten the tree.
    ready: --scope <id> narrows to descendants.
  - facets: 'things facets' lists declared facets (scope, priority, area);
    'things facets <key>' shows the value distribution plus an unset bucket.
  - schema: 'things schema [<command>]' emits JSON Schema for inputs/outputs.

Other rules:
  - Unknown top-level JSON keys are rejected ({"tite":"x"} fails loudly); keys
    inside "properties" are free-form (except the reserved "kind", a tombstone
    that errors and points you to top-level "subtype"). Titles forbid control
    characters. An unknown --fields path errors; a missing value is omitted.
  - update: title/body/status replace (omit to leave); properties merge (null
    deletes a key).
  - 'message' is a payload field; --message is an invocation-level fallback for
    bulk lines (per-line wins; supplying both for one op errors).
  - Audit: every mutation writes a 'changes' row; 'things log <id>' merges
    change events (kind="change") with linked comments (kind="note").
  - Conventional properties (free-form): priority (critical|high|medium|low),
    area (facet), seq (integer, sibling ordering in tree/ready).

Procedure (boots-on-ground how-to, fetched when you're doing that activity):
  things prime <topic> — planning · working · verifying · triage · start-project

`

func (c *PrimeCmd) Run() error {
	if c.Topic != "" {
		if !slices.Contains(topicOrder, c.Topic) {
			return &thingserr.ValidationError{
				Field:   "topic",
				Message: fmt.Sprintf("no procedure topic %q (known: %s)", c.Topic, strings.Join(topicOrder, ", ")),
			}
		}
		body, err := topicFiles.ReadFile("topics/" + c.Topic + ".md")
		if err != nil {
			return fmt.Errorf("read embedded topic %q: %w", c.Topic, err)
		}
		fmt.Print(string(body))
		return nil
	}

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
