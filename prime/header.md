things — a structured task system for agents and humans.

Commands:
  things new    --body '{"title": "...", "body": "...", "status": "open", "properties": {...}}' [--fields ...]  (creates work)
  things comment <id> --body '{"body": "..."}' [--fields ...]   (a note homed on the id)
  things show   <id>... [--fields id,title,...|all|slim]   (one JSON Lines (JSONL) line per id, in order)
  things list   [--filter '{"frontier": ["ready"], "properties": {...}}'] [--fields ...] [--project <id> | --all-projects]
  things update <id> --body '{"title": "...", "status": "done", ...}' [--fields ...]
  things delete <id> [--fields ...]   (tombstone the thing + rows it owns; distinct from status:canceled)
  things link   <source> <target> --body '{"type": "child_of"}' [--fields ...]
  things unlink <source> <target> --body '{"type": "child_of"}' [--fields ...]
  things apply  --body '<op-tagged JSON Lines>' [--fields ...]   (one transaction, $ref handles)
  things tree   <id>... [--depth N] [--fields ...] [--project <id> | --all-projects]   (one JSON Lines tree object per id, in order)
  things ready  [<target>...] [--fields ...] [--project <id> | --all-projects]
  things claim  <id>...   (mark work as being worked now → sets the claimed signal, out of `ready`)
  things release <id>...   (clear the claimed signal)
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
  Per-field file refs are separate from the whole-payload --body @file source:
  prose fields (body on new, update, and apply new/update ops; body on comment)
  may be {"@file":"path"} to store that file's raw contents. Goal outcome/verification
  are literal strings only — no {"@file":...} sentinel support yet.

JSON Lines (JSONL) wire format (new, comment, update, link, unlink):
  - stdin and stdout are JSON Lines — one JSON object per line, no top-level arrays.
    N input lines → N output lines, positionally aligned. A per-line failure is
    {"error":...,"code":...,"input":{...}} on that line; others still process;
    the process exits non-zero if any line errored.
  - Singular fast path: a positional id (update) or source/target (link/unlink)
    applies to a single payload line. Supplying both positional and in-payload
    is an error. For multi-line bulk, put the id(s) in each payload line.

Variadic reads (show, tree) — positional ids in, JSON Lines out:
  - Take one or more positional ids and stream one JSON Lines line per id in input
    order. No stdin; the ids ARE the input. An unresolved id (or, for tree, a
    root outside the active project) streams a per-line
    {"error":...,"code":...,"input":"<id>"} envelope on its line and the rest
    still resolve; the process exits non-zero if any id errored. "input" is the
    raw id string, not a JSON object. Single-id output is one line, unchanged.

things apply — one transaction, the one-call "plan + children + edges" form:
  - Each line is {"op":"new"|"update"|"link"|"unlink"|"delete", ...payload}, the payload
    being exactly what that command takes. A 'new' may declare "ref":"$name";
    any LATER line uses $name wherever an id is accepted. Refs are forward-only.
    Edges are link ops; 'new' carries no inline edge fields.
  - All-or-nothing: a failing op rolls back the whole batch, exits non-zero, and
    names it. Output is JSON Lines aligned 1:1 with input (real ids substituted).
      things apply --body '{"op":"new","ref":"$p","title":"plan","type":"plan","goals":[{"outcome":"X is true","verification":"run Y and see Z"}]}
      {"op":"new","ref":"$c","title":"step 1","type":"task"}
      {"op":"link","source":"$c","target":"$p","type":"child_of"}'
    A task needs its parent in the SAME transaction (see the invariants below), so
    apply is the only way to file one.

THE MODEL — two nouns. A thing's kind is the authored "type" field; status and
edges carry the rest.
  work    — the thing-to-be-done. "type" says which, and the type is what
            decides whether a thing is pickable and how it closes:
              observation — noticed, not yet adopted as work. Carries no goals,
                            never actionable, and closes done (addressed) or
                            canceled (dismissed) on a message alone.
              task        — a committed step inside a plan, carrying no goals of
                            its own: the plan holding it is what verifies it. It
                            is actionable from its position in the tree — nothing
                            to approve first — and closes done on the executor's
                            message.
              plan        — committed work carrying its own goals. Actionable
                            once every goal is approved, and closes done only
                            once every goal is achieved and fresh.
            It is authored, never derived: 'new' defaults it (goals in the
            payload -> plan, else observation), an explicit value wins where the
            invariants below allow it, and nothing retypes a row afterwards.
            Two rules hold on every write, checked against the FINAL state of
            the call: live goals require type "plan" (so promote in the same
            payload that adds them, and tombstone the goals in the same payload
            that demotes), and a live task needs a live plan-or-task child_of
            parent (so author one with 'new' + 'link' in one apply; tasks may
            nest under tasks; reopening a task the cancel cascade closed needs
            its parent reopened in the same call). Filter on it:
            --filter '{"type":["plan"]}'. A plan's body inherits to descendants
            via child_of ('show' surfaces it as inherited_context). The
            free-form "subtype" reading aid (bug, idea, question, ... any
            non-blank string) is a separate label with zero behavior.
  comment — a note, one call: 'things comment <id>'. The body is the
            content; it lives in a standalone comments table with a single,
            mandatory home (the id, stored as thing_id; a comment's scope is its
            owning thing's), takes no
            status/goals/subtype. A comment is an utterance
            ABOUT a thing — attributed, append-only — versus the body, which is
            what the thing IS; reach for it rather than bolting a dated, signed
            section into a body. Use it for context or a stated decision ("use
            the 3 test files in X"; "Decision: one table"). 'show' surfaces a
            thing's OWN comments under comments[] (each with provenance:
            created_at/created_by/session) and an ancestor's under
            inherited_context — how guidance reaches whoever picks up the work.

  A noticing splits two ways — say which before filing: one about the ARTIFACT is
  work of type observation ("the sink is in the wrong place"), and a goalless
  'new' defaults to exactly that; one about your own PROCESS is a comment ("I
  wasted four turns before realizing the sink moved").
  Artifact → work; process → comment.

Status is the authored disposition (work only) — what a human declares, not where
the work has got to:
  open → done | canceled
    open      — the one live status: noticed, and any work in flight. The default
                when new omits status.
    done      — confirmer accepts (terminal).
    canceled  — closed without landing (terminal).
  Progress is NOT authored. Planning is committing to a thing — typing it, and
  for a plan, declaring its goals and getting them approved; the derived
  `frontier` below reports where the work stands.
  "Someone is working this" is NOT a status either: it is the `claimed` signal,
  set by `things claim <id>` and cleared by `things release <id>` (see frontier below).

  A PLAN — and only a plan — carries GOALS. Each goal is one row fusing
  an "outcome" (the end state, stated as something true once it lands, not the
  activity of getting there) to its "verification" (how you confirm the outcome
  holds — a command, a file, a test, or explicitly human-checkable). Together a
  goal's outcome and verification are the TARGET, fixed at planning; the path
  that reaches them (the decomposition into tasks and nested plans, the route)
  is free to reroute in flight. Changing the target — redeclaring a goal's
  outcome or verification — is re-planning, not routing.

  Goals in a `new`/`update`/`apply` payload merge by id, the same way
  `properties` merges by key: `{"id":"<goal-id>", "outcome"?, "verification"?,
  "position"?}` edits that goal in place; no `id` appends a fresh declared goal;
  `{"id":"<goal-id>","remove":true}` tombstones that goal only. A goal the
  payload doesn't name is left alone — omission never deletes. `{"id":"<goal-id>"}`
  with no other field is an error (a bare id mutates nothing, so it's a typo, not
  a no-op); an id naming no live goal on the thing, or named twice in one
  payload, also errors. `new` (and apply's `new` op) has no live goals to match
  against, so it authors every entry as fresh and rejects `id`/`stamp`/`remove`.

  A goal moves declared → approved → achieved via append-only STAMPS, each
  carrying actor/session provenance. A stamp is a `stamp` object nested in
  that goal's entry on an `update`/`apply` payload:
  `{"goals":[{"id":"<goal-id>","stamp":{"verdict":"..."}}]}` — there is no
  standalone stamp command. When one entry both edits and stamps the same goal,
  the edit applies first (recomputing the goal's content digest), then the stamp
  binds to the digest just written — revise and approve the revision in one call.
  rejected (drops an approved/declared goal back to declared) and unmet (drops an
  achieved goal back to approved) are stamp verdicts, not states of their own —
  they live in the stamp history and move the derived state back a gate.
  approved/achieved require both outcome and verification non-blank — a goal
  that says only half of it can't be stamped forward, only rejected (still
  legal on a one-sided goal, since that's how it goes back for repair).
  STALENESS IS DERIVED, NOT AUTHORED: a goal's content digest is a hash of its
  outcome and verification; a stamp binds the digest it blessed; a goal is stale
  when its current digest no longer matches the latest stamp's bound digest.
  Editing a goal reopens exactly that goal for re-review, leaving its siblings'
  identity and stamps untouched — position/metadata edits don't change the digest.
  Position is a stored integer. Reordering removes the goal from its old slot,
  closes that gap, then inserts it at N while shifting later goals; local writes
  keep positions contiguous from 1 through N. Reads sort by (position, id).

  One schema-enforced gate on the payload: a "message" to land at done/canceled
  (work only — on both update transitions and direct creates at terminal
  status). A plan with no goals yet is legal, not an error — it's the
  mid-shaping state, and it goes quiet through the frontier (blocked, reason
  no_goals) instead of a write being refused. (Closing a parent has its own
  check, below.)
  Closing a parent accounts for open child_of descendants first: an update to
  done fails while any descendant is open (done is a strict completion gate).
  Canceling a parent and `things delete` cascade by default over the
  exclusively-owned child_of subtree — the eligible descendants go with the
  parent (a descendant shared with a parent outside the closing subtree is
  preserved, not touched), and the descendants that closed come back in the
  output's effects.

  Achievement is a fresh-eyes gate, not a human gate: a goal reaches "achieved"
  only once its verification is walked against the artifact and holds — by fresh
  eyes (a subagent or separate session, never the context that did the work),
  and that walk IS the stamp's note. The verification is the contract — grade
  against it, not the route: the plan was free to reroute, so an unexpected
  implementation that meets it still passes; stamp a goal unmet, not a different
  choice. A human-checkable goal (e.g. approval) halts it and engages the user;
  otherwise the loop never blocks on human attention, which owns direction-setting
  alone. Once every goal on a PLAN is stamped achieved and fresh, it
  derives `reviewable` — its confirmer lands it done. A task has no goals, so it
  never passes through reviewable: its worker's report is what lands it.
  Handoff is a pointer — a branch
  and an id: the done message tells the story, the thing carries the
  context the next agent needs; if a handoff needs explaining prose, the thing is
  defective.

  CLOSING IS TYPE-CONDITIONAL. A PLAN's transition to done is rejected unless it
  carries at least one goal and every goal is stamped achieved and fresh — done
  means finished, and a plan is the type that says what finishing meant. An
  OBSERVATION or a TASK closes done on the message alone: neither carries goals,
  so there is no goal state to check, and the closer's judgment is the whole
  contract. canceled is the universal exit for every type, message required.
  The plan gate is on the transition, not a one-time migration — a plan already
  stored done stays done untouched, but reopening it means earning done again.

  An observation is work nobody has committed to yet: a bug report, an idea, a
  friction someone hit. It is never actionable, so it never appears in `ready` —
  no flag needed. Nothing closes it for you. When you decide to act on it,
  upgrade it IN PLACE rather than filing a second row that points back at it:
  expand the body, then either retype it `task` under the plan absorbing it, or
  retype it `plan` and declare its goals in the same payload. An observation
  replaced by better work is the cancel case — cancel it and link it to the
  survivor (`duplicate_of`, or `supersedes` for a true replacement), which says
  "replaced by better work" rather than lying that it was finished.

Edges (source→target): child_of (decomposition; body inherits), blocks
  (sequencing), supersedes (true replacement), duplicate_of, relates_to
  (tangential — no context inheritance).

frontier (derived, on show/list/ready/tree):
  ready       — live work of type task or plan, neither blocked nor reviewable.
                A TASK is ready from its position — it has no goals to approve,
                so an unblocked task under a settled plan is pickable as filed.
                A PLAN is ready once every goal is approved and fresh (achieved
                goals mixed with approved-but-not-yet-achieved ones still count).
                An OBSERVATION is never ready; it mirrors its status instead.
                `things ready` additionally excludes a thing with a live claim
                (see `claimed` below) — claiming doesn't change which frontier
                value a thing reads, only whether `ready` hands it out.
  blocked     — live task-or-plan work held open by any of: an unfinished blocks
                predecessor, its own or one on a live child_of ancestor (a
                blocked plan gates its entire subtree, so a child with no blocker
                of its own still reads blocked, reason ancestor_blocker, until
                the plan's blocker lands); ANY open child_of child, of any type —
                an observation captured under it counts, because you can't land a
                parent over work filed under it and the done gate rejects it
                either way, and the reason says which kind (open_child vs
                unplanned_child); a live child_of ancestor PLAN whose own goals
                are unapproved, stale, or absent (reason ancestor_unapproved —
                a plan that hasn't settled what its subtree is for hands out no
                steps); a goal of its own that is unapproved (no live stamp yet,
                or its latest stamp is rejected) or has gone stale (its text
                moved past the version the last stamp blessed); or being a PLAN
                with no goals at all (reason no_goals).
                A claim doesn't unblock it either — a claimed thing with an open
                blocker still reads `blocked`.
  reviewable  — a live PLAN, unblocked, all of its goals achieved and fresh, and
                whose child_of children are all terminal. Plans only: a task
                carries no goals, so the rollup would be vacuously true and
                swallow every ready task. Its confirmer lands it done: a human,
                or — for a member inside a given target's closure during a
                `things prime executing` drive, never the target itself — the
                orchestrator, on the strength of the fresh-eyes achieved stamps.
  else mirrors raw status (open, done, canceled) — every observation, and every
  terminal row. Nothing derived ever overwrites a status you authored.

claimed (signal, not a frontier value — on show/list): whether a live claim
  record (`things claim`) is held on the thing right now. It rides alongside
  whatever frontier value the thing already reads instead of replacing it — a
  claimed thing can read `ready`, `blocked`, or `reviewable` with `claimed`
  layered on top (`"claimed":true`; omitted when false). `things claim <id>`
  sets it and drops the thing out of `things ready`; `things release <id>`
  clears it. A claim is local runtime state (session + time) and never edits
  the thing's own row. One holder at a time: claiming a thing another session
  holds is rejected with `claim_held` (re-claiming your own is idempotent), and
  claiming a terminal thing is rejected — there's nothing left to work. Closing a
  thing clears its claim, so a closed thing never reports a holder.

frontier_reasons (derived, on show/list/ready/tree): a typed list explaining a
  `blocked` frontier, naming what to go act on — [{type, thing_id}, ...] where
  type is one of open_blocker (an unfinished blocks predecessor),
  ancestor_blocker (an unfinished blocks predecessor of a live child_of ancestor
  — thing_id is the blocker to go land, not the blocked ancestor),
  ancestor_unapproved (a live child_of ancestor PLAN whose goals are unapproved,
  stale, or absent — thing_id is that ancestor, the plan to go settle),
  open_child (an open child_of child that has a goal — real work still in
  flight), unplanned_child (an open child_of child with no goal — every open
  observation, and every open task, which carries no goals by invariant),
  goal_unapproved (a goal that is unapproved or stale — thing_id here is the
  goal's own id, not a thing), no_goals (a PLAN with no live goals — the only
  reason whose thing_id is the blocked thing itself, because it is the row to go
  edit). Empty (and omitted) for every other frontier value.

things ready — the actionable frontier: every thing whose own `frontier` field
  is 'ready' and that no live claim is holding (`claimed` — someone is already on
  it). No roll-up: a parent with an open child surfaces the children, and
  joins only once they land. Comments never appear — they aren't `things` rows.
  'unblocks' counts what each row would free if landed.
  With no arguments, the frontier is all work. Pass one or more positional
  <target> ids to ask "what can I do now to get these done": ready returns the
  frontier of the targets' combined completion closure — each target, its
  transitive child_of descendants, AND the transitive unfinished blocks
  predecessors that gate them (plus those predecessors' own child_of
  decomposition), stopping at terminal nodes. So a blocker OUTSIDE a target's
  child subtree still surfaces. A plan gates its whole subtree two ways — an
  unfinished blocks predecessor on the plan, or its own goals unapproved, stale,
  or absent — so `ready <plan>` hands back the blocker to go land, or nothing at
  all until the plan's goals are approved, never the gated leaves. A plan held
  open only by its own open children is the ordinary case: the children surface
  and the plan joins once they land. Multiple targets union their
  closures (a shared dependency appears once). Targets are an orthogonal axis to --project: the
  closure can reach a prerequisite in another project, but the boundary still
  filters the frontier, so cross-project prerequisites are dropped from the
  result — whenever that happens (empty result or partial) ready prints a stderr
  note pointing at --all-projects.

Projects (query-time boundary). A scope is a typed 'kind:value' id stored on the
  things.scopes column — git:<remote>, project:<name>, or path:<dir>. Resolution
  unions a .things.toml (project = "...") walking up from cwd with the normalized
  git origin remote, so a thing can carry both; $THINGS_PROJECT is an exclusive
  pin that overrides both. None resolve → queries fail loudly. list/ready/tree
  default-filter to the resolved scopes and new stamps them onto things.scopes;
  the 'project:' line below shows the current resolution. --project <id> retargets
  one query (a bare value is classified, a typed id passes through); --all-projects
  drops the boundary (mutually exclusive). Orthogonal to ready's positional
  targets, which scope to a completion closure.

Multi-actor (concurrent sessions can share a store). Every write stamps actor
  (who — a person like `md`, or a harness like `claude-code/<ver>`) and session
  (which run) as first-class columns. 'show'/'list' render the composite as
  `actor · session` (the created_identity/updated_identity derived projections).
  An empty session reads as a human acting directly — a person at a terminal, not
  a harness run. So a status you didn't set is ANOTHER ACTOR's write, not
  corruption: read the identity to see who, and respect their in-flight work
  (a `claimed` signal marks a leaf someone is working) rather than overwriting it.
  Export your session
  (THINGS_SESSION, or the harness's session id) or your writes read as human —
  wire it up so provenance stays attributable.

Querying:
  - list defaults to the live set {open}; pass an
    explicit "status" array to include terminal. Filter shape:
    {"status":[...], "type":[...], "unparented":true, "frontier":[...], "subtype":[...], "priority":[1,-1], "search":"text", "properties":{"area":"cli"}}.
    type/subtype/priority are top-level filter keys; property values take a
    single value or any-of array. type selects the authored kind
    (observation|task|plan), any-of like status. unparented:true keeps only
    things with no live child_of parent — the forest roots. priority is membership ([1,-1]) or an inclusive
    range object ({"min":1} or {"min":-1,"max":1}). status selects the authored
    lifecycle value; frontier selects on the derived value (same vocabulary as
    ready/show/tree) WITHIN whatever status already matched — it narrows, it
    never widens the default live-status prefilter. So frontier=["ready"]
    returns the ready set; reaching a frontier that mirrors a terminal status
    (e.g. frontier=["done"]) also requires widening status to include it.
  - To find whether a thing about some topic exists, use the "search" filter —
    the canonical way to find a thing by text, not a `list | grep` pipe. It is a
    case-insensitive substring scan (OR across whitespace-separated terms) over a
    thing's title/body, its goals' outcome/verification, plus its comments, ANDed with the rest
    of the filter:
      things list --filter '{"search":"extension plugin"}'
  - --fields: shapes any record-output command's output — new, comment, show, list,
    update, delete, link, unlink, apply, tree, and ready all take it, same grammar. The
    value is a comma-separated list of dotted paths (--fields id,title,priority) OR a
    named set: all (the full shape) or slim (the smallest confirmation shape —
    id,title,status for things, source_id,target_id,type for edges, id,thing_id,body for
    comments). list/ready/tree default to the working view
    (id,title,status,frontier,claimed,type,subtype,priority — claimed is omitted when
    false, so it shows only on a thing someone holds — plus ready's unblocks and
    list's updated_identity), carried on every node including tree descendants; show defaults to
    all; the thing mutations (new/update/delete) default to the same working view (the
    full row is the deliberate --fields all ask), link/unlink/comment to a trimmed
    default. apply projects each op by its own result type, so an omitted --fields gives
    the same per-op defaults — the working view for new/update/delete ops, the trimmed
    edge default for link/unlink ops. facets and schema are introspection commands
    with fixed output shapes — they do NOT take --fields.
  - tree: --depth N (0=unlimited); refuses a root outside the active project
    unless --project/--all-projects. --fields narrows per-node fields only; the
    children subtree is always rendered, so a field list can't flatten the tree.
    ready: positional <target> ids scope to those targets' combined completion
    closure (see 'things ready' below).
  - facets: 'things facets' lists declared facets (area);
    'things facets <key>' shows the value distribution plus an unset bucket.
  - schema: 'things schema [<command>]' emits JSON Schema for inputs/outputs.

Other rules:
  - Prose fields (body/comment; a goal's outcome/verification): fewest plain
    words that remove ambiguity — completeness is pinning the decisions that
    matter, not adding words.
  - Unknown top-level JSON keys are rejected ({"tite":"x"} fails loudly); keys
    inside "properties" are free-form except keys that shadow current top-level
    fields/columns. Titles forbid control
    characters. An unknown --fields path errors — with a properties.<key> hint when the
    bare name is a plausible property key (--fields area suggests properties.area); a
    missing value is omitted.
  - update: title/body/status replace (omit to leave); properties merge (null
    deletes a key); goals merge by id (edit/append/remove/stamp — see GOALS above;
    omission never deletes).
  - 'message' is a payload field on new/update; the --message flag is an
    invocation-level fallback for bulk lines (per-line wins; supplying both for
    one op errors). Edges carry no message: link/unlink reject both a 'message'
    field and the --message flag.
  - priority: a signed-int column valued -1/0/1 (1 = more important, 0 = normal,
    -1 = less; default 0), validated to that set on write. Higher sorts first, so
    tree/ready surface priority 1 before 0 before -1; note this INVERTS the P0/P1
    convention where a lower number means higher priority. Set it on new/update
    bodies as a top-level field ({"priority":1}), like goals/subtype.
  - Conventional properties (free-form): area (facet).

Procedure (boots-on-ground how-to, fetched when you're doing that activity):
  things prime <topic> — planning · working · executing · verifying · triage · start-project · operating

