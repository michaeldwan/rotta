things — a structured task system for agents and humans.

Commands:
  things new    --body '{"title": "...", "body": "...", "status": "observed", "properties": {...}}' [--fields ...]  (creates work)
  things comment <id> --body '{"body": "..."}' [--fields ...]   (a note homed on the id)
  things show   <id>... [--fields id,title,...|all|slim]   (one JSON Lines (JSONL) line per id, in order)
  things list   [--filter '{"status": ["planned"], "properties": {...}}'] [--fields ...] [--project <id> | --all-projects]
  things update <id> --body '{"title": "...", "status": "done", ...}' [--fields ...]
  things delete <id> [--fields ...]   (tombstone the thing + rows it owns; distinct from status:canceled)
  things link   <source> <target> --body '{"type": "child_of"}' [--fields ...]
  things unlink <source> <target> --body '{"type": "child_of"}' [--fields ...]
  things apply  --body '<op-tagged JSON Lines>' [--fields ...]   (one transaction, $ref handles)
  things tree   <id>... [--depth N] [--fields ...] [--project <id> | --all-projects]   (one JSON Lines tree object per id, in order)
  things ready  [<target>...] [--fields ...] [--project <id> | --all-projects]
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
      things apply --body '{"op":"new","ref":"$p","title":"plan","subtype":"plan"}
      {"op":"new","ref":"$c","title":"step 1","status":"planned","goals":[{"outcome":"X is true","verification":"run Y and see Z"}]}
      {"op":"link","source":"$c","target":"$p","type":"child_of"}'

THE MODEL — two nouns; behavior comes from status and edges, never from a type tag.
  work    — the thing-to-be-done. Issues, plans, tasks, milestones, and
            questions are all work, distinguished only by the free-form
            "subtype" reading aid (any non-blank string; zero behavior). A plan
            is just work with children whose body inherits to descendants via
            child_of ('show' surfaces it as inherited_context).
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

  "Observation" splits two ways — say which before filing: a maybe-actionable
  noticing about the ARTIFACT is work at status=observed ("the sink is in the
  wrong place"); a noticing about your own PROCESS is a comment ("I wasted four
  turns before realizing the sink moved"). Artifact → work; process → comment. A
  question is work with `subtype=question`; its openness blocks its parent's
  readiness.

Status carries the progression (work only):
  observed → planned → active → submitted → done | canceled
    observed  — noticed, no commitment. The default when new omits status.
    planned   — every goal declared; the observed→planned step IS planning.
    active    — claimed, in flight.
    submitted — doer believes it's done against its goals, asking to confirm.
    done      — confirmer accepts (terminal).
    canceled  — closed without landing (terminal).

  A thing has one or more GOALS. Each goal is one row fusing an "outcome" (the
  end state, stated as something true once it lands, not the activity of getting
  there) to its "verification" (how you confirm the outcome holds — a command,
  a file, a test, or explicitly human-checkable). Together a goal's outcome and
  verification are the TARGET, fixed at planning; the path that reaches them (the
  decomposition, the route) is free to reroute in flight. Changing the target —
  redeclaring a goal's outcome or verification — is re-planning, not routing.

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
  carrying actor/session/host provenance. A stamp is a `stamp` object nested in
  that goal's entry on an `update`/`apply` payload:
  `{"goals":[{"id":"<goal-id>","stamp":{"verdict":"..."}}]}` — there is no
  standalone stamp command. When one entry both edits and stamps the same goal,
  the edit applies first (recomputing the goal's content digest), then the stamp
  binds to the digest just written — revise and approve the revision in one call.
  rejected (drops an approved/declared goal back to declared) and unmet (drops an
  achieved goal back to approved) are stamp verdicts, not states of their own —
  they live in the stamp history and move the derived state back a gate.
  STALENESS IS DERIVED, NOT AUTHORED: a goal's content digest is a hash of its
  outcome and verification; a stamp binds the digest it blessed; a goal is stale
  when its current digest no longer matches the latest stamp's bound digest.
  Editing a goal reopens exactly that goal for re-review, leaving its siblings'
  identity and stamps untouched — position/metadata edits don't change the digest.
  Position is a stored integer. Reordering removes the goal from its old slot,
  closes that gap, then inserts it at N while shifting later goals; local writes
  keep positions contiguous from 1 through N. Reads sort by (position, id).

  Two tool-enforced gates, nothing else: at least one declared goal for a row to
  rest in planned/active/submitted (the write is rejected naming "goals" if none
  exist); a "message" to land at done/canceled (work only — on both update
  transitions and direct creates at terminal status). observed and terminal are
  exempt from the declaration gate; terminal writes still require a message.
  Legacy rows that already violate the declaration gate can still receive
  unrelated edits; touching status or goals rechecks the gate.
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
  alone. Once every goal on a `planned` thing is stamped achieved and fresh, it
  derives `reviewable` — a human lands it done. Handoff is a pointer — a branch
  and an id: the done/submitted message tells the story, the thing carries the
  context the next agent needs; if a handoff needs explaining prose, the thing is
  defective.

  Evidence is work that never declares a goal: a bug report or observation that
  motivates work without committing anyone. It can't reach planned, so it never
  appears in ready — no flag needed: with no goal it fails the gate that guards
  planned. It auto-closes to done when its last non-canceled addresser lands done
  (the addresses edge kept, the addresser's output reporting it under effects,
  relation resolved_evidence); the derived `addressed` frontier is the backstop
  for strays the auto-close can't reach. Stale evidence dies by manual cancel.

Edges (source→target): child_of (decomposition; body inherits), contributes_to
  (grouping toward a container; surfaces on target as 'contributors'; landing
  the container never closes contributors), blocks (sequencing), addresses
  (motivation→implementation, e.g. plan addresses issue; surfaces as
  'addressed_by'), supersedes (true replacement), duplicate_of, relates_to
  (tangential — no context inheritance).

frontier (derived, on show/list/ready/tree):
  ready       — work, planned, every goal approved and fresh (achieved goals
                mixed with approved-but-not-yet-achieved ones still count), no
                unfinished blocks predecessor, no open committed child, not
                reviewable. active is in-flight, not pickable: it mirrors to
                `active` and is absent from `ready`.
  blocked     — a planned thing held open by an unfinished blocks
                predecessor, an open child_of child that carries an approved
                (or achieved) goal — committed work; a non-terminal child with
                no approved goal (raw evidence) never blocks — an open
                (non-terminal) incoming addresses edge — work already being
                tackled by other work isn't pickable — OR a goal that is
                unapproved (no live stamp yet, or its latest stamp is rejected)
                or has gone stale (its text moved past the version the last
                stamp blessed), including a thing with zero live goals. (An active
                thing with an open blocker stays `active`, not blocked —
                active is in-flight, not pickable.)
  reviewable  — a planned thing whose own goals are all achieved and fresh,
                and whose child_of children are all terminal (in the same
                committed sense as blocked). A human lands it.
  addressed   — evidence whose addressing work all landed done.
  else mirrors raw status (observed, submitted, done, canceled).

frontier_reasons (derived, on show/list/ready/tree): a typed list explaining a
  `blocked` frontier, naming the edge sources that caused it — [{type,
  thing_id}, ...] where type is one of open_blocker (an unfinished blocks
  predecessor), open_child (an open child_of child carrying an approved goal),
  open_addresser (an open incoming addresses edge), goal_unapproved (a goal
  that is unapproved or stale — thing_id here is the goal's own id, not a
  thing). A thing blocked purely on having zero live goals names no reason (no
  goal exists to name). Empty (and omitted) for every other frontier value.

things ready — the actionable frontier: every thing whose own `frontier` field
  is 'ready'. No roll-up: a parent with an open child surfaces the children, and
  joins only once they land. Comments and answered questions never appear;
  unanswered questions do. 'unblocks' counts what each row would free if landed.
  With no arguments, the frontier is all work. Pass one or more positional
  <target> ids to ask "what can I do now to get these done": ready returns the
  frontier of the targets' combined completion closure — each target, its
  transitive child_of descendants, AND the transitive unfinished blocks
  predecessors that gate them (plus those predecessors' own child_of
  decomposition), stopping at terminal nodes. So a blocker OUTSIDE a target's
  child subtree still surfaces. Multiple targets union their closures (a shared
  dependency appears once). Targets are an orthogonal axis to --project: the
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

Multi-actor (the store is shared; concurrent sessions write it). Every write
  stamps an identity triple as first-class synced columns: actor (who — a person
  like `md`, or a harness like `claude-code/<ver>`), host (which machine), and
  session (which run). 'show'/'list' render the composite as `actor@host ·
  session` (the created_identity/updated_identity fields, derived projections).
  An empty session reads as a human acting directly — a person at a terminal, not
  a harness run. So a status you didn't set is ANOTHER ACTOR's write, not
  corruption: read the identity to see who, and respect their in-flight work
  (active = claimed) rather than overwriting it. host (not actor) is the
  last-writer-wins tiebreak, so rewriting the actor on a row never reverts it.
  Export your session (THINGS_SESSION, or the harness's session id) or your
  writes read as human — wire it up so provenance stays attributable.

Querying:
  - list defaults to the live set {observed,planned,active,submitted}; pass an
    explicit "status" array to include terminal. Filter shape:
    {"status":[...], "frontier":[...], "subtype":[...], "priority":[1,-1], "search":"text", "properties":{"area":"cli"}}.
    subtype/priority are top-level filter keys; property values take a
    single value or any-of array. priority is membership ([1,-1]) or an inclusive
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
    (id,title,status,frontier,subtype,priority — plus ready's unblocks and list's
    updated_identity), carried on every node including tree descendants; show defaults to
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

