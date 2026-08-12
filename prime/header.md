things — a structured task system for agents and humans.

SETUP (one-time per machine): `things setup <target>` installs the plugins
wiring things into a harness (`all`, `claude-code`, `opencode`, `pi`,
`codex`) — idempotent, safe to rerun after an upgrade. Nothing else to
configure; see Projects below for how a project boundary resolves.

Commands (list/tree/ready also take --project <id> | --all-projects, see
Projects below):
  things new     --body '{"title":"...","type":"note","body":"...","status":"open"}'  (the default if type is omitted; not adopted as work)
  things comment <id> --body '{"body":"..."}'   (context or a stated decision, homed on the id)
  things show    <id>...   (one JSONL line per id, in order)
  things list    [--filter '{"frontier":["ready"]}']
  things update  <id> --body '{"title":"...","status":"done",...}'
  things delete  <id>   (tombstone the thing + rows it owns; distinct from status:canceled)
  things link    <source> <target> --body '{"type":"child_of"}'
  things unlink  <source> <target> --body '{"type":"child_of"}'
  things apply   --body '<op-tagged JSON Lines>'   (one transaction, $ref handles)
  things tree    <id>... [--depth N]   (one JSONL tree object per id, in order)
  things ready   [<target>...]
  things claim   <id>...   (see claimed, below)
  things release <id>...
  things schema  [<command>]   (JSON Schema for inputs/outputs; no arg = index; everything above except claim/release, whose reference is this file)
  things setup   <target>   (see SETUP above)
--fields (comma-separated, or `all`/`slim`) shapes output the same way on
new/comment/show/list/update/delete/link/unlink/apply/tree/ready — not
claim/release/schema, which are fixed-shape. Every command takes --help.
`things prime <topic>` below is the how-to for an activity; `things schema
<command>` is the exact payload grammar for one call.

Mutations (new, comment, update, link, unlink, apply) take --body: literal
JSON, `@path` a file, or `@-` stdin (read only when named explicitly; a
heredoc piped to @- avoids quoting). A prose field (body; comment's body) may
instead be `{"@file":"path"}`, that file's raw contents. stdin/stdout are JSON
Lines, N in → N aligned out; a per-line failure streams
`{"error":...,"input":{...}}`, non-zero exit if any errored. A positional
id/source/target is the fast path for one line. `apply` files a plan plus its
children and edges in one all-or-nothing transaction — the only way to file a
task, since a task needs its parent in the same call (grammar: `things
schema apply`):
  things apply --body '{"op":"new","ref":"$p","title":"plan","type":"plan","goals":[{"outcome":"X is true","verification":"run Y and see Z"}]}
  {"op":"new","ref":"$c","title":"step 1","type":"task"}
  {"op":"link","source":"$c","target":"$p","type":"child_of"}'

THE MODEL — two nouns, work and comment. A thing's kind is its authored "type"
field (note/task/plan) — never derived, and nothing retypes a row on its
own; an explicit update may author a new type (a note refined into a task
or plan). Status (open/done/canceled) and edges apply to any type; neither
determines it.
  note — noticed, not adopted as work. No goals, never actionable.
    Closes done (addressed) or canceled (dismissed) on a message.
  task — a committed step in a plan; it carries no goals and is not graded on
    its own. Actionable from position, nothing to approve first. Closes done on
    the executor's message.
  plan — committed work with its own goals. Actionable once every goal is
    approved. Closes done only once every goal reads `achieved` — the
    one type whose done is gated, not message-only.
  Two invariants, checked against the FINAL state of the call: live goals
  require type "plan" (promote/demote in the same payload); a live task needs
  a live plan-or-task child_of parent (author both via 'new' + 'link' in one
  apply). A plan's body inherits to descendants via child_of ('show':
  inherited_context). "subtype" (bug, idea, question, ...) is a free-form
  reading label, zero behavior. Filter: --filter '{"type":["plan"]}'.

  A UNIT is the smallest unit of work: a task, or a plan with nothing open
  under it — what `things ready` hands you. It names a position, not a type:
  a plan becomes a unit once everything under it closes.

  A GOAL fuses an "outcome" (the end state, true once it lands) to its
  "verification" (the check that shows it landed — a command, a test, a look at
  the artifact) — together the TARGET, fixed at planning. The target holds
  still; the path to it is free to reroute — redeclaring a goal is
  re-planning, not routing.

  A goal moves declared → approved → achieved via append-only STAMPS
  (`{"goals":[{"id":"...","stamp":{"verdict":"..."}}]}` on update/apply, no
  standalone command; grammar: `things schema update`). Those three states are
  the whole progression. `achieved` means someone ran the verification against
  the artifact and wrote what they saw as the stamp's description; grade
  against the verification, not the route.

  A goal's `state` is the whole answer — there is no staleness flag beside it.
  Editing the goal text voids the stamp and reads `declared` again: the target
  moved, so it needs approving again. Otherwise only a later stamp moves a
  goal, so an `achieved` one stays achieved while work lands around it. An
  `unmet` stamp captures a failed check without erasing stamp history; if the
  goal's plan was already `done`, that write reopens the plan to `open`.
  Re-checking is the runner's call, not the store's — see `things prime
  executing`.

  Handoff is a pointer — a
  branch and an id: the done message tells the story, the thing carries the
  context the next agent needs; if a handoff needs explaining prose, the
  thing is defective.

  Edges (source→target): child_of (decomposition; body inherits), blocks
  (sequencing), supersedes (true replacement), duplicate_of, relates_to
  (tangential, no context inheritance).

  A comment ('things comment <id>') is created append-only, attributed to an
  actor, homed on exactly one thing — an utterance ABOUT a thing, not part of
  what the thing IS ('show': comments[] on the thing itself, inherited_context
  from an ancestor). Create it with `things comment`; remove it irreversibly
  through its thing: `things update <thing> --body
  '{"comments":[{"id":"<comment-id>","remove":true}]}'`. The array removes
  several comments on one thing; use several `apply` update ops across things.
  A noticing splits two ways — say which before filing:
  Artifact ("the sink is in the wrong place") → work of type note (a
  goalless 'new' defaults to it); process ("I wasted four turns before
  realizing the sink moved") → comment.

frontier (derived, on show/list/ready/tree) — where a thing actually stands:
  ready — live task-or-plan, unblocked, not reviewable. A task is ready from
    position (no goals to approve); a plan once every goal is approved.
  blocked — live task-or-plan held open. frontier_reasons names why (thing_id
    is the row to go act on): open_blocker (unfinished `blocks` predecessor),
    ancestor_blocker (one on a child_of ancestor, gates the subtree),
    ancestor_unapproved (ancestor plan's own goals unapproved or absent),
    open_child (an open task, or plan carrying a goal, direct child or first
    one behind a note-only child_of path),
    unplanned_child (an open goalless plan child nobody has scoped yet; the
    reason never names a note),
    goal_unapproved (its own goal still `declared`, thing_id: the goal),
    no_goals (a plan with none at all, thing_id: itself),
    open_descendant (agenda, not blocker — see reviewable). That last one
    rides a reviewable thing, so reasons present never means blocked; read
    frontier itself.
  reviewable — a live plan, unblocked, every goal `achieved`, each direct
    task/plan child and first task/plan behind notes
    terminal. Whatever is still open underneath remains for delivery review:
    frontier_reasons names every open descendant open_descendant (thing_id: the
    descendant) — any type, at any depth, under a child that has already closed
    as readily as a direct one. That set is exactly what `done` is refused over,
    so working the agenda to empty is what clears the close. They gate nothing —
    the plan is reviewable with them open. Its confirmer
    closes it done: a human, or — for
    a member inside a `things prime executing` target's closure — the
    executor, which never closes the target plan itself.
  else — mirrors raw status (open/done/canceled).
claimed (signal, not a frontier value): a live claim (`things claim`) rides
  alongside whatever frontier value the thing reads ("claimed":true, omitted
  when false) — local runtime state (session+time), never an edit to the
  row. One holder at a time (another session's hold errors `claim_held`;
  re-claiming your own is idempotent; a terminal thing errors); closing
  clears it. `things ready` excludes a live claim.
stale (signal, not a frontier value): a live thing untouched for more than 14
  days reads "stale":true, omitted when false. It is a derived triage hint;
  it never gates pickability.

things ready — everything 'ready' and not claimed. No arguments → all work.
  Positional <target> ids → those targets' combined completion closure
  (child_of descendants plus unfinished `blocks` predecessors gating them) —
  a blocker outside a target's subtree still surfaces, and a plan gated only
  by its own unapproved goals hands back nothing until you settle them.
  'unblocks' counts what landing a row would free.

Projects (query-time boundary). A scope is 'kind:value' — git:<remote>,
  project:<name>, or path:<dir>. $THINGS_PROJECT, if set, is an exclusive pin:
  a typed kind:value id is kept verbatim, and a bare value is classified by
  shape. Otherwise the boundary is the union of a `.things.toml` (project =
  "...", walking up from cwd) and the normalized git origin remote — if neither
  resolves, queries fail loudly. list/ready/tree default-filter to the
  resolved scopes and `new` stamps them on; --project <id> retargets one
  query, --all-projects drops the boundary. This header's context block's
  'project:' line shows the current resolution.

Multi-actor: every write stamps actor/session; an empty session reads as a
  human at a terminal, so a status you didn't set is another actor's write,
  not corruption. Export THINGS_SESSION for attribution.

Querying: `list --filter` defaults to {status: open}; `things schema list`
  has the exact shape. `search` is the canonical way to find a thing by text
  — a substring scan over title/body/goals/comments, ANDed with the rest of
  the filter: `things list --filter '{"search":"extension plugin"}'`.
  `tags` is a top-level set of normalized labels. `new` creates it, `update`
  replaces it, and `list --filter '{"tags":["api","web"]}'` matches every
  named tag.

Other rules:
  - update: title/body/status replace (omit to leave), properties merge (null
    deletes a key), goals merge by id, and comments merge as remove-only entries
    (see THE MODEL above).
  - 'message' is required to close (done/canceled), a payload field on
    new/update only; --message is a bulk-line fallback (per-line wins, both
    errors). link/unlink carry no message; apply takes no invocation-level
    --message, but each of its `new`/`update` ops carries `message` inline in its
    own payload — that is how a terminal-status op inside apply supplies the
    message its close requires.
  - `done` fails while a child_of descendant is open — a task's own gate doesn't count
    open notes, a plan's still counts every one. Canceling cascades by default over the
    exclusively-owned subtree too, but never over an open note: a canceled row's open
    notes stay open, whatever type is closing. `things delete` cascades over that
    subtree with no such exclusion — delete means the row should not exist anywhere,
    notes included.

Procedure (boots-on-ground how-to, fetched when you're doing that activity):
  things prime <topic> — planning · implementing · executing · goal-verification · delivery-review · triage · operating
