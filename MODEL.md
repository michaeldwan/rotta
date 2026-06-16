# things — the model

This document states the model `things` implements. It is the surviving output
of the 2026-05 design sessions (derivation archived in `notes/archive/`). It is
present-tense and decisive: what's here is decided; what's not here is either
in the rip list at the bottom or doesn't exist yet.

## The principle

**The tool exists to make correct agent behavior the cheapest behavior.**
Agents don't lack ability; they lack standing and context. Left alone, an
agent that hits a contradiction confabulates instead of asking, and an agent
handed a vague ticket guesses instead of refusing. Every feature in this tool
must reduce the agent's cost of doing the right thing — capture, halt,
inherit, refuse — or it is ontology and gets cut. Prose conventions decay
across sessions; schemas don't. The tool enforces structure; skills judge
semantics.

## Two nouns

- **work** — the thing-to-be-done. Status, outcome, conditions, edges.
- **comment** — a note: helpful context or a stated choice, attached to work or
  floating in scope. Complete the moment it's written — no status, no outcome,
  never picked up — and captured in one call (`things comment`). Its body is the
  content; it homes on a single thing (or floats in scope) and inherits down
  `child_of` to every descendant, so a note pinned to a plan reaches whoever
  picks up a leaf. The
  agent's export-learnings and context channel; input to the next triage pass.

A comment is an utterance *about* a thing at a point in time — attributed and
append-only — as opposed to the body, which is what the thing *is*. When you
want to say something about a thing (context for whoever picks it up, a stated
decision, a process noticing) reach for `things comment`, not a dated, signed
section bolted into the body. The body is edited in place and reads as the
current state; comments accrete and carry their own provenance (who, when, which
session). `things show` surfaces them first-class: a thing's own comments under
`comments[]`, an ancestor's under `inherited_context` — each with its provenance.

Comment subsumes what used to be two separate record types: nothing in the tool
treated them differently, so they are one noun. A stated decision is just a
comment whose body says so ("Decision: one table").

One disambiguation prime must state, because the vocabulary overlaps:
"observation" spans two shapes. A maybe-actionable noticing about the artifact
is **work at status=observed** ("the sink is in the wrong place"); a process
noticing is a **comment** ("I wasted four turns before realizing the sink
moved"). Artifact → work; process → comment.

These are the surfaces. The old `issue | plan | task | note` taxonomy is gone:
issues, plans, tasks, milestones, and questions are all `work`; notes are
`comment`s. Subtypes (`bug`, `idea`, `milestone`, …) are reading aids with zero
system behavior. Behavior comes from status and edges only.

## Status carries the progression

```
observed → planned → active → submitted → done
                                        ↘ canceled
```

- **observed** — someone noticed something. No commitment. Weight-equal with
  every other observation regardless of the author's confidence; the leveling
  is deliberate.
- **planned** — outcome (and optional conditions) declared. The observed →
  planned transition *is* the planning step, at any size. If an outcome isn't
  worth articulating, the work isn't worth doing.
- **active** — claimed, in flight.
- **submitted** — doer claims complete against the stated outcome.
- **done** — confirmer accepts against conditions. Terminal, requires message.
- **canceled** — terminal-not-shipping. Requires message.

Tool-enforced gates, exactly two: `outcome` non-empty at `planned`; message at
terminal status **on work**. Everything else (who transitions, quality of
outcomes) is skill/judgment territory.

**Delete vs. canceled.** Two separate live concepts, on different axes.
`canceled` is a *work disposition*: a decision not to ship that stays visible and
queryable — the record and its history remain, you just won't do it. Delete
(`things delete <id>`) is about *record existence*: the row should not exist
anywhere — an accidentally-filed secret, a mistaken entry, a test record. Delete
tombstones the thing and the rows it owns (properties, comments, incident edges)
and removes it from every read surface; the tombstone syncs, so the deletion
propagates and never resurrects from a lagging peer. A delete also removes the
thing's audit trail — its change rows are deleted, so `things log <id>` returns
not-found like every other surface; the merge re-applies that purge against the
propagating tombstone, so the log never resurrects either. There is no undelete.
Reach for canceled when the work was real but won't happen; reach for delete when
the record should never have existed.

**Records vs. processes.** The progression is work's lifecycle. A comment is a
record, not a process — it is complete the moment it's written, so it's created
at `done` and never transitions (`canceled` remains available for retraction,
paired with a superseding comment where one exists). It carries no outcome and
never appears in ready. The terminal-message rule does not apply: the body *is*
the record, and a separate message would be double-entry. A comment lives in a
standalone `comments` table — not a `things` row — with exactly one home
(`thing_id`, or NULL when floating); it syncs as its own last-write-wins table
(a retraction is a `deleted_at` tombstone). It is never a work-relation: no
edge carries a comment, so it can't leak into `edges` or be mistaken for a
dependency. Skill-layer expectation, not tool-enforced: a comment that states a
decision is homed on what it constrains; a free-standing note may float in its
scope.
Solo-operator contract: anyone transitions anything, but `done` is a fresh-eyes
gate, not a human gate. Work lands `done` only after its conditions are walked
against the artifact by fresh eyes — a subagent or a separate session, never the
context that did the work — and that walk is the done message. A condition only
a human can check (explicit approval) halts the walk and engages the user;
approval is part of verification, not a separate gate. Otherwise the execution
loop does not block on human attention, which owns direction-setting alone.

**Fields.** `outcome` — the what ("user can sign up with email").
`conditions` — constraints defining success; optional, scales with size. Body
stays free-form narrative.

## Evidence is work without an outcome

A bug report, complaint, or observation that motivates work without committing
anyone to act is just **work that never declares an outcome**. It can never
reach `planned`, so it never appears in pickup — no flag, no type check; the
exclusion falls out of the outcome gate. Its effective_status derives from
edges: it closes when *all* things addressing it land `done` (canceled
addressing work doesn't count toward closure). Stale evidence dies by
manual cancel with message. Containers (milestones, releases) get the same
treatment via `contributes_to` backlinks: effective_status derived from
contributors, never hand-maintained. One rule, two applications: **shape-state
is derived from edge topology, not driven by hand.**

## ready is a query, not a status

There is exactly one "ready" agents consume: the `things ready` command, which
returns the derived intersection —

```
status=planned (or active)
AND no unfinished blocks predecessors
AND no open children — unfinished decomposition is not pickable;
    open questions are the motivating case, not a special case
AND within --scope <id>, when a workstream is named
```

No stored status is named ready, and there is no stored focus. A session
narrows the frontier with `ready --scope <id>`: the workstream is the ancestor
chain — a thing is "within" its plan by `child_of` — and the binding to *this*
session lives in the conversation, not a row. Claiming is just status=active
(`things pickup`); the db stores nothing a session can lease. Changing a query
is cheap; restructuring data is expensive.

## Edges

`child_of` (decomposition; plan bodies inherit to descendants — this is the
sink-toilet fix), `contributes_to` (grouping toward milestones/releases;
closing the container never closes contributors), `blocks` (sequencing),
`addresses` (motivation → implementation; inverse `addressed_by`),
`supersedes` (true replacement), `duplicate_of`, `relates_to` (tangential,
no context inheritance).

Questions are small work items (outcome: "answer recorded") whose openness
blocks their parent's derived readiness. No question primitive.

## Projects

A project is **not a row and not a primitive**. It is the existing `scope`
facet. Canonical identity: normalized git remote. Resolution order: a config
file (`.things.toml`, `project = "..."`) found walking up from cwd → git
remote → fail loudly (never guess). Worktrees resolve via their remote for
free; non-repo contexts (notes folders, adjacent repos) use the config file.
The boundary is a context boundary enforced at query time: `list` / `ready` /
`tree` default-filter to the resolved project; `--project X` /
`--all-projects` escape it. One database, one sync, for all projects.

## The cycle

**Triage** (human + agents: what matters, what's done, accept submitted work,
process the comment pile) → **planning** (often agent-led: the intent→plan job —
turn direction into planned work with outcomes and walkable conditions; the
artifact is judged, not the process) → **execution** (agents, autonomous; halt
cleanly on under-specified work — reject or escalate, never re-plan in flight).

The trigger is human presence, not a calendar. Only triage is bounded by human
attention; everything else scales with agent throughput. Batching is by
objective, sized as needed — no sprint metronome. Sessions are planning *or*
working, never both.

## Call economics — the spec that replaces further methodology

| Intent | Budget |
|---|---|
| Capture an observation (artifact) | 1 call (`new`, minimal required surface; heredoc) |
| Capture a note or decision against work | 1 call (`things comment`) |
| File a plan with N children, linked | 1 call (`apply`, batch with local refs) |
| Pick up work (full context) | 1 call (`show` with inherited context) |
| Move status | 1 call |

Batch mutations gain **local refs**: NDJSON lines may declare `"ref":"$h"`
and later lines reference `$h` wherever an id is accepted; the batch is one
transaction, all-or-nothing. This is the compound-ops answer; a code-mode/JS
surface, if ever needed, compiles to the same format. Every command's
input/output gets a published JSON Schema; MCP waits until a non-shell client
needs it. No flag-based capture surface — argv is unschema'd JSON, strictly
worse.

The standing test is now resolved (2026-06-15): capture is one call, so the
journal split has retired. `JOURNAL.md` is frozen as the bootstrap log, and tool
feedback files directly into `things` — `subtype=issue` for friction,
`subtype=idea` for a want. Markdown stopped winning on price once capture cost
one call, and the undrained log had begun to rot; that settled it.

## Not a memory system

things is the coordination layer for work in motion — not a memory manager,
not a context store, not a knowledge base. Always-on project context lives in
AGENTS.md / CLAUDE.md; the repo is the memory. The flow between them is the
promotion gradient: a stated decision proves project-wide reach → promote it to
AGENTS.md; AGENTS.md material may incubate as a things comment first.

**Durable value drains out of things continuously.** A stated decision is
enforced while its work is in flight, then embodied in the shipped artifact or
promoted; a comment is consumed by the next triage pass; evidence
either grows addressing work or dies. The invariant: **nothing in things is
the only home of something the project would die without.** Losing the db
costs the in-flight window — coordination state, unshipped decisions, one
cycle of learnings — never the correctness of the surviving project. If
something precious has sat in things for months, that's a promotion failure
to fix, not a durability gap to engineer around. (The allowed long-lived
residents: the evidence pile, which holds "might matter later" cheaply, and
decisions whose work hasn't shipped.)

## Rip list — cut or deferred until pain

Size signal (tree shape suffices) · issue auto-decay (manual cancel) ·
milestone quorum thresholds (all-contributors-terminal surfaces done-eligible;
human lands it) · built-in triage agent · saved views / focus affordances
beyond a filter · further TUI investment · MCP server · capture command ·
status convenience verbs (until frequency data) · grand WORKFLOW.md (the
agent-facing contract is `prime`; it gets shorter, not longer) · multi-party
transition governance.

## Lineage

Derivation, pressure-tests, and calibration history: `notes/archive/`
(methodology.md, WORKFLOW.md, ROADMAP.md, JOURNAL_DIGEST.md). Tool
architecture: `ARCHITECTURE.md` (update alongside the migration, not before).
Self-reference caveat: this project's artifact is the tooling itself, which
blurs evidence-vs-comment; derive future methodology calls from
non-self-referential cases.
