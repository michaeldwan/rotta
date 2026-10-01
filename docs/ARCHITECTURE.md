# things — architecture

How `things` is built: storage, schema, derivation, the CLI contract, project
resolution, and config. This is the *mechanics* doc.

- **What `things` is and why** → `README.md` (the problem and the thesis) and
  `WORKFLOW.md` (the model and the cycle — nouns, status, edges). Vocabulary and
  semantics live there; this doc does not restate them. The one rule it does keep is
  the design principle below, because it governs what gets built here.

---

## Design principle

**Make correct agent behavior the cheapest behavior.** Agents don't lack ability —
they lack standing and context: an agent that hits a contradiction confabulates
instead of asking, because guessing is one step and pushing back is five. So every
feature earns its place by making the right move cost less than the wrong one —
capturing the bug you just hit, halting on the contradiction, inheriting a decision
someone already made, refusing work with no declared goal. A feature that doesn't
lower that cost is decoration, and it gets cut. The tool enforces structure;
judgment about meaning stays with the agent.

---

## Storage

The live server is the TS CLI (`packages/cli`), installed by `mise run binstall`
as `~/bin/things` and serving on port 7720. Its store is a directory: `--dir`,
else `$THINGS_DIR`, else `~/.config/things` (a copy run from a source checkout
has no default and requires `--dir`). It holds `config.json`, one database per
project at `projects/<project>.db`, each project's backups under
`backups/<project>/`, and `server.lock`, the running server's pid and port. A
project is its database, not a set of scopes. The rest of this section, like
the CLI contract, MCP server and Config sections, describes the Go CLI, whose
`things.db` sits in the same directory, left as it was at the cutover for
rollback.

The Go CLI keeps one local storage directory per machine. `$THINGS_DIR` is
canonical and defaults to `$XDG_CONFIG_HOME/things` (or
`~/.config/things` when `XDG_CONFIG_HOME` is unset). The SQLite DB is
`things.db` inside that directory. Local backups live as files at the top of
`backups/` in the same directory.

Installed release builds reject `$THINGS_DIR` combined with `$THINGS_DB` or
`--db`, then resolve in this order: `$THINGS_DIR`, `--db`, `$THINGS_DB`, default.
If both exact-path shims are set, `--db` wins. An exact path remains the DB path
and its parent becomes the directory for config and backups. Release builds
ignore `$THINGS_ISOLATED_DIR`.

Untagged source builds (`things-dev`, `go run`, or `go build` without the release
tag) ignore `$THINGS_DIR`, `$THINGS_DB`, `--db`, and the default. They resolve
only from mandatory `$THINGS_ISOLATED_DIR`, or fail before opening a store. This
keeps branch binaries off live data even when live release variables are set.

The DB layer is `internal/db`, built on `zombiezen.com/go/sqlite` with a
`sqlitex.Pool` (size 10). Connections open with WAL journaling,
`foreign_keys = ON`, `busy_timeout = 5000`, and `synchronous = NORMAL` (safe
under WAL, faster than FULL). Schema is a sequence of embedded SQL files in
`internal/db/migrations/`. Each file is named `NNN_name.sql`; the migration
runner parses that filename version, applies files in numeric order, and sets
`PRAGMA user_version` to the filename version after each migration lands.
Migration runs on its own connection, opened and closed before the pool exists.

Not all of the schema is migrated. The five views that derive goal state and the
frontier — `goals_current`, `ancestor_blockers`, `unapproved_ancestors`,
`things_frontier`, `frontier_reasons` — are `TEMP` views defined as embedded
SQL files in `internal/db/views/`, one per view, created on each pooled
connection the first time it is used. Changing a derivation is an edit to one
of those files rather than a new migration. The three `*_live` views stay
persistent, and since migration 048 nothing requires it. The pin was the
`committed_subtree_*` triggers, which named `things_live` and `edges_live` — a
main-schema trigger can't name a connection-local temp view. 048 dropped all
five, so all three stay persistent by inertia; whether they can move is open.
No migration reads them: across `migrations/`, every statement naming one is a
`CREATE VIEW`, a `CREATE TRIGGER`, or a `DROP VIEW`.
Keeping the temp views off the migrating connection matters too — `ALTER TABLE`
re-parses every schema object, temp views included, so a table-rebuild migration
would trip over a view reading the table mid-rename.

Query helpers (`Exec`, `Query`, `QueryRow`, `WithTx`) and CRUD functions
(`CreateThing`, `GetThing`, …) are free functions that take a `*sqlite.Conn`.
The connection is acquired once at the CLI boundary (`cmd/things/main.go`) and
passed down — functions never touch the pool directly.

---

## Schema

Tables are `STRICT`; lookup tables are `WITHOUT ROWID`. Independently mutable
records carry `updated_at` / `updated_by` provenance and soft-delete columns
(`deleted_at` / `deleted_by`); live-row reads filter on `deleted_at IS NULL` via
partial indexes. Soft deletion keeps removed rows available for diagnostics and
preserves the option to add recovery tooling later. Claims are runtime state, and
scopes and tags are JSON arrays on `things`, so none are separate mutable rows.

### `things`

```
id, title, body, status, type, created_at, updated_at,
created_by, updated_by, created_session, updated_session,
subtype, deleted_at, deleted_by
```

The one work table. `type` is the authored kind — exactly
`{note, task, plan}` (migrations 039 and 049, validated in
`internal/db/validate.go`); WORKFLOW.md defines what each type means. The tool
never writes `type` on its own — the one exception is a creation-time default,
where `new` with goals in the payload lands `plan` and a goalless `new` lands
`note`. Two invariants hold on every write, checked against the
transaction's final state (`internal/db/type_invariants.go`): live goals require
type `plan`, and a live task needs a live plan-or-task `child_of` parent.

`status` is the authored disposition enum — exactly `{open, done, canceled}`
(migration 038 renamed `observed` to `open`), with `open` the one live value and
the other two terminal. It is pure lifecycle: it carries no type meaning, so a
future value like `deferred` slots in without disturbing anything. Progress is
not stored here either — it derives into `frontier` (below).
`subtype` is a free-form reading aid with zero system behavior. The forest
surfaces — the CLI `tree` and the web SPA — share one sibling order,
applied while `view.Forest` or `view.Subtree` assembles the tree and consumed
verbatim by both. At every level, the base order is live before terminal,
then type (`plan`, `task`, `note`), subtree recency descending, and id. Subtree
recency is the newest `updated_at` or comment `created_at` on the thing or any
loaded descendant. After that base sort, each unfinished `blocks` prerequisite
chain is grouped immediately before its highest-ranked unfinished dependent
when both are siblings; completed prerequisites and cross-subtree edges don't
change the order. Body is markdown. The `created_*`/`updated_*` identity twins
are the per-write provenance — see the identity model below.

Bare `things ready` is the all-work actionable frontier. With one or more
positional target ids, `ready` instead returns the frontier of the targets'
combined *completion closure* — the fixpoint of each target plus its transitive
`child_of` descendants plus the transitive unfinished `blocks` predecessors that
gate them (and those predecessors' own `child_of` decomposition), stopping at
terminal nodes and walking only `child_of` and `blocks`. It answers "what can I
do now to get these done," so it pulls in a prerequisite blocker outside a
target's child subtree — distinct from descendant-only scoping. Multiple targets
union their closures; the closure decides membership, after which the same
eligibility predicate and ordering select the frontier (`internal/db/ready.go`).
Plain `ready` excludes claimed rows. `--include-claimed` keeps rows that would
qualify without their claim, returning `claimed: true` with the claim's `session`
and `claimed_at`. A blocked or reviewable claim doesn't qualify, and an empty
session remains an empty string when the harness provides no session id.

The project boundary is orthogonal and still filters the frontier, so a closure
that reaches a prerequisite in another project drops it from the result. Whenever
the boundary drops a ready closure member — an empty frontier, or a partial one
that would otherwise read as the whole story — `ready` prints a stderr note
pointing at `--all-projects` rather than letting the result mislead. The count is
the size difference between the all-projects and bounded closure frontiers
(`cmd/things/ready.go`).

### `goals`

```
id, thing_id, outcome, verification, position,
content_digest, created_at, created_by, created_session, updated_at,
updated_by, deleted_at
```

A plan has one or more goals; notes and tasks carry none, and invariant 1
refuses a write that would leave a goal on either. Each goal is one row fusing an `outcome` (the
end state, true once it lands) to its `verification` (how you confirm it) — 1:1, so
sufficiency is structural: no outcome without a check, no orphan check. `position`
is the stored order. Local edits remove a goal from its old slot, close that gap,
and insert it at the requested slot while shifting later goals, so live positions
stay contiguous from 1 through N. `content_digest` is the first 128 bits of
SHA-256 over `outcome`, a NUL (0x00) separator, and `verification`
(`db.ContentDigest`) — the NUL keeps the split unambiguous (without it, moving a
character across the boundary, e.g. "ab"+"c" vs "a"+"bc", would hash
identically) — authored in Go on the one path that writes goal text — no
trigger. It is the text-staleness key: a stamp records the digest it blessed,
and the goal is stale when its current digest no longer matches (migration 025
replaced the earlier `content_version` counter and its `goal_content_bump`
trigger with this -- see `stamps` below). Migration 018 ported each thing's
former prose into a single goal, verbatim (no parsing —
the two lists didn't correspond), each wrapped in a `[MIGRATED — replace with
value-framed goals before approving]` note. Migration 021 then removed the old
columns.

Goals are authored inline in `new`/`update`/`apply` payloads — there is no
separate `things goal` command. `new` (and `apply`'s `new` op) treats the array
as fresh authoring: `"goals":[{"outcome":"...","verification":"..."}]`.
`update`/`apply`'s `update` op treats it as a merge, reconciled entry-by-entry
against the thing's live goals, matched by an optional `id` (`ReconcileGoals`
in `internal/db/goal.go`):
  - `{"id":"<goal-id>","outcome":"...", "verification":"...", "position":...}` —
    edits that goal in place. A real edit to `outcome`/`verification` recomputes
    `content_digest`, so that goal alone reopens for re-review; its siblings'
    identity and stamps are untouched. A position edit shifts siblings to keep
    their stored order contiguous.
  - no `id` — appends a fresh declared goal.
  - `{"id":"<goal-id>","remove":true}` — tombstones that goal only.
  - A goal the payload doesn't name is left alone: omission never deletes.
  - `{"id":"<goal-id>"}` with no other field is rejected — a bare id mutates
    nothing, so it's treated as a typo rather than a silent no-op. An unknown or
    duplicate id in one payload also errors.

This replaced an earlier design that tombstoned every live goal and re-authored
the array from scratch on any update — that path deleted unnamed siblings and
reset every stamp's staleness binding on an unrelated edit.

### `stamps`

```
id, goal_id, verdict, description, actor, session, bound_digest,
write_order, created_at, deleted_at
```

A stamp is a reviewer's immutable, append-only verdict on one goal, recorded by
nesting a `stamp` object inside that goal's entry in an `update`/`apply`
payload: `{"goals":[{"id":"<goal-id>","stamp":{"verdict":"...","description":"..."}}]}`.
There is no standalone stamp command — stamping folds into the same goals merge
`ReconcileGoals` performs, so a forward stamp can land in the same call as the
edit it blesses: any field edit on that goal entry applies first (recomputing
`content_digest`), then the stamp inserts and binds to the digest just written.
`verdict` is one of `approved`, `achieved` (forward-moving), `rejected` (removes
approval), or `unmet` (records a failed verification without granting approval).
`declared` is not a stamp verdict -- it is the derived state of a goal that has
never been stamped (`goals_current.state` with no live stamp), and the verdict
enum (`CreateStamp` in `internal/db/stamp.go`) rejects it. `bound_digest` is the
goal's `content_digest` at insert, set by `CreateStamp` rather than the caller.
For forward stamps, `goals_current` compares that binding with the current goal
text. It ignores an `unmet` stamp's binding and derives approval from the latest
non-`unmet` stamp, so a failed check can't re-bind edited text that nobody
approved. Because `bound_digest` is a plain authored column that nothing
recomputes after insert, the corruption caused by the earlier
`stamp_bind_version` trigger -- un-staling an approval after the goal changed --
is now unrepresentable. Stamps are kept for the review trail, not concurrency
control (this is a local single-user tool).

`CreateStamp` refuses `approved` or `achieved` when the goal's `outcome` or
`verification` is blank or whitespace-only. Those verdicts bless the goal
forward, so a one-sided goal can't receive either one. `rejected` and `unmet`
stay exempt because neither grants approval -- review and verification results
can still land while a one-sided goal is being repaired. An `unmet` stamp also
reopens its owning plan from `done` to `open`. The status change and stamp land
atomically, preserve the full stamp history, and leave `canceled` plans alone --
cancellation never claimed that the goals were achieved.

`goals_current` is a view (defined in `internal/db/views/goals_current.sql`) that is the
shared read path (CLI, web) for a goal plus its derived review state: every
live goal LEFT JOINed to its latest live stamp (ties broken by `created_at`, then
`write_order`, then `id`), so a goal with no stamp still appears at `state =
'declared'`. `achieved` and `approved` map directly to their corresponding
states; `rejected` and no stamp map to `declared`. When the latest verdict is
`unmet`, the surfaced verdict and description come from that failed check, but
approved-ness comes from the latest non-`unmet` stamp: a fresh `approved` or
`achieved` stamp yields `approved`, while a rejection, stale forward stamp, or
no prior stamp yields `declared`. The view folds an edit's voiding effect into
that answer, so `state` alone is what the goal reads right now. When the goal's
`content_digest` differs from the `bound_digest` on the stamp that granted
approval, the approved target moved and the goal drops to `declared`. No
staleness flag sits beside `state`. The known cost: an edited goal and a
never-stamped goal both read `declared`, so `state` can't distinguish them.
Content staleness stays derived at read time, never authored.

Migration 048 dropped the other half. Until then an achieved stamp also bound the
plan's committed `child_of` subtree through a materialized version counter
(`committed_subtree_versions`) and five write-side triggers, so closing a child
lapsed the plan's achievement back to `approved`. That machinery existed to
decide when re-verification could be SKIPPED, which means it had to model exactly
which changes mattered — and getting that wrong cost a migration each time (046
narrowed it after a title edit three levels down was sending finished plans back
through verification). The drive re-walks every goal in the target's closure once
the diff stops moving, which is stronger and needs no prediction.

### `things_frontier` / `frontier_reasons`

These are views (introduced in migration 024), not tables — there is no schema
to declare, only the SQL that computes them. The definitions in
`internal/db/views/` identify the first task or plan on each `child_of` path
whose intermediate rows are all notes. Each recursive child predicate is correlated to the thing being
derived, so a targeted lookup starts from that thing's direct children instead
of materializing note paths across the whole graph. Recursive `UNION`
deduplicates shared paths and terminates even if legacy data contains a cycle;
a self filter keeps the cycle from making a thing its own child.
`things_frontier` computes one row per live thing: `frontier`, the same derived
value the `Derivation` section below describes. `frontier_reasons` explains a
`blocked` value by naming what to go act on, one row per
`(thing_id, type, source_id)` —
`open_blocker`, `ancestor_blocker`, `ancestor_unapproved`, `open_child`,
`unplanned_child`, `goal_unapproved`, or `no_goals`. The two child reasons split
open task/plan rows by type and goals: `open_child` for a task or a plan carrying
a goal (decided, real work in flight — declared goals included),
`unplanned_child` for a goalless plan nobody has scoped yet. The row may be a
direct child or the first committed descendant behind a note-only path.
Notes never contribute a blocking reason -- the reason names the
committed row to act on.
`no_goals` is the one reason whose `source_id` is the blocked thing
itself, because the goalless plan is the row to go edit.

One reason type explains a `reviewable` value instead: `open_descendant`, one
row per open thing under a reviewable plan, naming the review agenda so a
reviewer can't read `reviewable` plus achieved goals as "nothing left". It gates
nothing — nothing it names holds a plan out of review. It answers a different
question from the child walk above, which fires on `blocked` and stops at the
first committed row because there the reader wants the nearest actionable work.
Here they want everything in the way of closing, so the walk crosses every
`child_of` edge with no type test — the same full descent `AnalyzeChildClosure`
performs. The agenda therefore holds exactly what the `done` gate refuses over,
at any depth and whatever it hangs from, which makes working the agenda to empty
sufficient to clear the close. A self filter keeps a legacy cycle from naming
the plan itself.

A thing carrying reasons isn't necessarily blocked —
`Thing.Frontier` is the only thing that says so, and the web detail
pane heads the section "Frontier reasons", not "Blocked by".

The predicate matches `ready`'s rules (`internal/db/ready.go`'s doc comment
spells them out in prose): a thing is `blocked` if it has a non-terminal
`blocks` predecessor — its own, or one inherited from a live `child_of`
ancestor via the `ancestor_blockers` view (migration 037): a blocked plan gates
its entire subtree, so `ready` never hands out a unit whose plan is waiting on
a prerequisite. The inherited check is a recursive descent, but it stays
direct-per-ancestor — each ancestor contributes only its own direct live
blockers, and the descent passes through terminal intermediates the same way
the targeted-ready closure does. A thing is also `blocked` if it has a
non-terminal task or plan at the first committed row of a `child_of` path, or a
goal reading `declared` — never approved, rejected, or edited past what its
stamp bound. An approved goal blocks nothing, neither its own plan's row nor,
through `unapproved_ancestors`, the descendants building toward it. Migration 041 excludes notes from this
reviewability gate while leaving the done gate unchanged, and makes notes
transparent when committed work sits below them. Direct task/plan
children behave unchanged, and a task/plan row stops the walk even when deeper
committed descendants remain. `AnalyzeChildClosure` itself still walks every
type in the full recursive descendant closure — a task's own done gate
additionally drops the note-typed ones from what it counts before gating (see
the done gate below); a plan's gate does not. For a cancel or delete
cascade it holds out preserved boundary descendants — a descendant with a live
`child_of` parent outside the closing subtree survives under that parent. The
done gate does not extend it that courtesy: it reads `AllOpenDescendants`, the
full reachable set unfiltered by subtree membership, so an open descendant
sharing a parent outside the closing subtree still blocks `done` the same as
one with no outside parent at all.

Migration 040 keyed all of this to `type`. The actionable branch is now
`type IN ('task', 'plan')` — a live task or plan — where before it was "has at
least one live goal" (migration 031, which had itself replaced a
`status = 'planned'` test). That change is what makes a task pickable: a task
carries no goals by invariant 1, so under the old test it read `open` forever.
Two blocking arms came with it. A live `child_of` ancestor plan whose own goals
are unapproved or absent gates its whole subtree
(`ancestor_unapproved`), propagated by the `unapproved_ancestors` view — the
second deliberate ancestor walk beside `ancestor_blockers`, same seed-then-
descend shape, a different gating condition. The test there is
approved-or-achieved, not achieved: building the descendant is what earns the
plan's goal, so gating on achievement would block the build that satisfies it.
And a plan with no live goals is
`blocked` on `no_goals`: the legal mid-shaping state, not an error, but nothing
can verify it, so nobody can pick it up. `reviewable` is a PLAN rollup only —
"every own goal achieved" is vacuously true of a goalless row, so
without the type test every unblocked task would read `reviewable` instead of
`ready`; a task closes on the executor's judgment and has no review state to sit
in. Off the actionable branch — every note, and every terminal row —
`status` passes through unchanged (`open`, `done`, `canceled`); the derivation
never overwrites an authored status with a name of its own. Migration 036
removed the one branch that did: it sat above the pass-through, so it renamed
deliberate cancels and hid them.

Before this view, that same predicate was encoded three times: `deriveFrontier`
(Go, one thing at a time from loaded edges), `attachFrontierBulk` (Go, bulk SQL
passes), and `ready.go`'s `ready_things` CTE (pure SQL) — kept in step only by
comments cross-referencing each other. The view makes it structural instead:
Go reads the derived value rather than re-deriving it, the same shape
`goals_current` already used for goal state. `internal/db/frontier.go` is now
a thin reader — `attachFrontierBulk` runs one bulk `SELECT ... FROM
things_frontier WHERE id IN (...)` and one bulk join against `frontier_reasons`,
sorts the reasons for a deterministic order, and assigns them onto each
`Thing`; it holds no set logic of its own.

The view owns the PER-THING frontier only — whether *this* thing, in
isolation, reads ready/blocked/reviewable. `ready.go` layers a
different kind of logic on top: which *set* of things the frontier command
returns. In global mode that's a transitive walk (blockedness propagates
through a done node: `c blocks b(done) blocks a` still leaves `a` blocked, a
case the view's direct-only check doesn't need to see because `ready.go`
handles the transitive closure separately). In targeted mode it's the
completion closure of named target roots. Both consume the view's per-thing
`frontier = 'ready'` value as the base membership test, then apply their own
walk on top — they don't recompute the predicate. The known asymmetry this
produces (a thing blocked only through a done node reads `things_frontier`
'ready' directly, yet the global `ready` walk still excludes it) is preserved
by the split, not resolved by it — and it extends to ancestor gating: a plan
blocked only transitively through a done node does not gate its children,
because `ancestor_blockers` sees each ancestor's direct live blockers only.

Why SQL views and not Go: the predicate is a pure function of data already in
SQLite (`things_live`, `edges_live`, `goals_current`), so computing it in SQL
means one bulk query instead of loading edges and goals into Go structs to
re-derive the same thing. It also collapses what were three call sites (single
read, bulk read, `ready`'s CTE) onto one definition, and keeps the predicate
readable as one `CASE` expression instead of scattered across Go conditionals.
`things_frontier` only reads `goals_current`; it doesn't duplicate the staleness
rule. That rule is one digest comparison between `goals.content_digest` and
`stamps.bound_digest`, with no triggers behind it.

### `properties`

```
thing_id, key, value, updated_at, updated_by, deleted_at, deleted_by
PRIMARY KEY (thing_id, key)
```

Uniform key/value metadata: location captured when a thing was filed is one
`filed_from` object (`cwd`, `worktree`, `git_dir`, `git_remote`); `agent` remains
a top-level property. Identity (`created_by`, `created_session`) has its own
columns on `things`. Caller-supplied properties are left as written, including
location-named keys. `value` is JSON (default `{}`), so a multi-valued key holds
a JSON array under a single `(thing_id, key)` row — multiplicity lives in the
value, not in the primary key. Classification
(labeling a thing for grouping and filtering) is not stored here — see
`tags`.

### `edges`

```
source_id, target_id, type, created_at, created_by,
updated_at, updated_by, deleted_at, deleted_by
PRIMARY KEY (source_id, target_id, type)
```

Directed relationships. `type` carries semantics (including whether context
inherits across the edge — see WORKFLOW.md for the set and meanings). Edges
carry only the relationship — no free-text note.

### `comments`

```
id, thing_id, title, body, created_at, created_by,
session, updated_at, updated_by, deleted_at, from_status, to_status
```

A comment carries context or a stated decision and is a standalone row — *not* a
`things` row. It has exactly one home (`thing_id`, `REFERENCES things(id) ON
DELETE CASCADE`): a dangling home is unrepresentable, and deleting a thing takes
its comments with it. Because no edge carries a comment, the double-surface and
edge-leak bugs of the old polymorphic model are structurally impossible. Create a
comment with `things comment`. Remove one through its owning thing with
`things update <thing> --body '{"comments":[{"id":"<comment-id>","remove":true}]}'`.
`comments` is a remove-only nested merge array on `update` and `apply`'s `update`
op: each entry names one live comment homed on that thing, omission leaves other
comments alone, and removal is irreversible. The array removes several comments
on one thing; several `apply` update ops cover several things.

Comments also carry status-transition narration. When an `update` changes status,
the close `message` (and any narration) lands as a comment tagged with the
`from_status`/`to_status` of that transition (e.g. `open→done`); both are NULL
for a freestanding `things comment`. This is the only narration surface — there is
no separate audit table — so the transition history reads inline from `things
show` alongside ordinary comments.

### `things.tags`

`tags` is a JSON array column on `things`. It holds freeform labels for grouping
and filtering. Labels are normalized on write -- lowercased with whitespace
collapsed to `-` -- so the same tag always reads back as the same string. Set it
through the `tags` field in a `things new` or `things update` payload; `things
list --filter '{"tags": [...]}'` matches things carrying all of the listed
tags.

---

## Identity model

The store is multi-actor: several sessions and humans can write one DB. Every
write records *who* made it, not just *when*. Each `things` row carries two
provenance fields, twinned across create and update:

- **actor** (`created_by` / `updated_by`) -- who acted: a person like `md`, or a
  harness. The CLI reads the harness from its environment
  (`claude-code_2-1-284_agent`); the MCP server reads it from each request's
  `clientInfo` as name/version (`claude-code/2.1.284`, `mcpActor`).
- **session** (`created_session` / `updated_session`) -- which run, read from the
  harness (`THINGS_SESSION` / `CLAUDE_CODE_SESSION_ID`). Empty means no session
  was known: a human acted directly, or the write came over MCP, which has no
  session.

The CLI records the identity of its process. The server records each request's
caller instead: `db.WithIdentity` attaches a `db.Identity` to the connection for
one call, and every write reads the actor and session from the connection
(`actorFor`/`sessionFor`), falling back to the process's. An MCP write records
the client (see MCP server, Identity). A dashboard status write records the
configured `owner` with no session: locally the person at the browser is the
owner, not whatever environment started the server.

Reads render actor and session together in the `created_identity` and
`updated_identity` projections in `show` and `list`. The pattern motivates the
agent-facing rule in `prime`: a status you didn't set is another actor's write,
not corruption -- read the identity and respect in-flight (`claimed`, a signal
alongside `frontier`) work rather than overwriting it. Identity records who
acted; the store arbitrates the claim itself. A claim is held by an opaque
holder string. The CLI's holder is its session (`SetClaim`). A caller with no
session -- the MCP server -- holds a claim by a token instead: `SetClaimByToken`
mints one when none is presented, returns it, and the caller passes it back to
re-claim or release. A claim also records the claiming actor (`claimed_by`) and,
from the CLI, the session, for display; the holder itself is never read back, so
`show`, the web API and a `claim_held` error never reveal a token.

`claim` admits one holder at a time: a live claim with a different holder is
rejected with `claim_held`, naming the actor and session that hold it, and a
terminal thing is rejected outright (nothing left to work). Re-claiming with the
holder that already holds it -- the same session, or the same token -- is
idempotent. The rejection is a check -- the claim reads the existing holder and
compares it -- and the write lock is what makes that check trustworthy: `WithTx`
opens an IMMEDIATE transaction, so the read and the upsert that follows cannot
interleave with another caller's, and two claimers can't both read "unclaimed"
and both write. A claim never outlives the work -- every terminal path (a
done/canceled transition, the cancel cascade) and the delete tombstone clear it
in the same transaction, so a closed thing never reports a holder and reopening
it resurrects no dead lease. Releasing by id alone is unrestricted: `things
release` (`ClearClaim`) drops any holder's claim, which is what makes a claim a
coordination lease rather than a lock, and is how a caller that lost its token
recovers. Releasing by token (`ClearClaimByToken`) drops the claim only if the
token holds it.

---

## Derivation

The schema is deliberately small; the interesting behavior is computed at read
time, not stored.

**`frontier`** is derived on `show` / `list` / `ready` from a thing's raw status,
its edges, its children, and its goals' derived state (`goals_current.state`) —
`ready`, `blocked`, `reviewable`, or a pass-through of
the raw status. It is the single source of "what state is this really in";
nothing re-derives pickability from `status` directly. `reviewable` is `ready`'s
counterpart at the other end of the cycle — a non-terminal PLAN whose goals all
read `achieved` (one test, since `state` reads `achieved` only while the stamp
still covers the goal's current text) and whose direct task/plan children and first
task or plan behind each note-only path are all terminal. It is a plan
rollup, keyed on `type` since migration 040 (see the frontier views above):
"every own goal achieved" is vacuously true of a goalless row, so
without the type test every unblocked task would read `reviewable` instead of
`ready`. Renamed from `done_eligible` when goal-review replaced the flat
declaration gate.

**`claimed`** is a signal, not a member of `frontier` — it rides alongside
whatever frontier value a thing already reads instead of overriding it (a
`ready` or `reviewable` thing can carry `claimed` too). It's the runtime
replacement for the retired `active` status: a row in the local `claims` table
(`thing_id` → `session`, `claimed_at`, written by `things claim` and cleared by
`things release`) sets `Thing.Claimed` and excludes the thing from plain
`things ready` while live. `ready --include-claimed` returns it only when it
passes the same frontier checks as unclaimed work. A claim never touches the
thing's own row, so claiming is not
an edit. (Full rules: WORKFLOW.md.)

**A derived signal is not landed until a human surface renders it**, and that
render ships in the same unit that introduces the signal — never as a followup.
The API serves the whole model, but the human surface (the web SPA)
has to pick each new signal up by hand; a field that rides to the browser typed
but unread is invisible to the people the signal is for. Adding a `frontier`
value, a `frontier_reasons` type, or a signal like `claimed` therefore includes:
the CLI/web rendering, and — for a filter vocabulary — a single writer both
the control and the matcher read (`db.Frontiers()` feeds `/api/meta`'s `frontiers`
key, which a status filter control and its client-side matcher would both consume, so a
vocabulary change flows through as data with no UI edit).

**Context inheritance** is the core primitive, and it is indifferent to `type`:
every `child_of` ancestor's context reaches a descendant, whatever the ancestor
is typed. An agent on a unit sees every ancestor's body and
comments without restatement, resolved by a recursive `child_of` walk
(`internal/db/inherit.go`, `ancestorsCTE`) — `show` surfaces a thing's own
comments under `comments[]` and ancestors' under `inherited_context`. The walk
follows `thing_id` and `child_of` only, never a comment edge.

**Gates** are enforced on write: landing at `done`/`canceled` requires a
message, including direct terminal creates, which forces a reason onto every
close. That is the only gate the schema enforces on status (`CreatePathGates`);
the parent-closure check below is a storage-level guard on the same transition.
A plan with no goals yet is not gated — it goes quiet
through the frontier instead (`blocked`, reason `no_goals`), so an unshaped plan
stays out of `ready` because it never derives `ready`, not because a write is
refused. That is the same trade migration 031 made when it retired the old
declaration gate (a row could not rest in `planned`/`submitted` without a goal),
and migration 040 kept when it moved the derivation onto `type`.

The `done` goal gate is type-conditional (`internal/db/thing.go`). A PLAN's
transition to `done` requires at least one goal and rejects the write unless
every goal reads `achieved` (`unachieved_goals`) — a plan is the type that
declares what finishing meant. A NOTE or a TASK carries no goals at all,
so neither has goal state to check: both close `done` on the message alone, on
the closer's judgment. `canceled` is the universal exit for every type. A goal
reaching `achieved` means someone walked its verification and stamped the result —
see `stamps` above and WORKFLOW.md. Closing a parent also accounts for open
`child_of` descendants before mutating: an update to `done` fails while any descendant
is open (done is a strict completion gate — open decomposition contradicts
"complete") — except a TASK's own gate, which first drops open descendants of
type `note` from that count: a note is captured, not decomposed, work, so it
does not block the task's own close. A PLAN's gate is unchanged, still
counting every open descendant, notes included. An update to `canceled`
cascades by default, canceling the eligible open descendants, but never a
note, whatever type is closing — an open note stays open under the canceled
row instead of being disposed of by the cascade. `delete` cascades by default
too, tombstoning every eligible descendant (terminal ones and notes included —
delete is untouched by this exception). Boundary descendants shared with a
parent outside the closing subtree are preserved either way. Because the
closure walk carries no status predicate, a note surviving a task's close or
cancel is still reachable from an ancestor plan, so it still counts as an open
descendant against that plan's own (unfiltered) done gate.

**`reparent_notes_to`** (`internal/db/reparent.go`) is how a PLAN gets past that
gate without hand-assembling graph surgery: named on an `update`, it sweeps the
closing row's open note descendants onto a destination plan in the same
transaction, before the gate runs — so the gate decides the close over the
post-sweep graph, and a refused close rolls the moves back with it. The
destination must be live, of type `plan`, and a `child_of` ancestor of the
closing row; each is its own refusal, and there is no null sweep (no valid
destination reaches a human instead of quietly orphaning the notes).

Parents are classified by REACHABILITY, not identity. A parent that is itself
being swept is left alone (a nested note rides along under it); a parent the
closing row reaches is unlinked; a parent under the destination is left alone,
because the destination's review already sees the note through it; anything
else refuses, naming the note and that parent (`foreign_note_parent`).
Everything the closing row reaches is also under the destination — the
destination is an ancestor — so those clauses overlap and that order is the
tiebreak. The destination edge is added only for a note left with no parent at
all after the unlinks; every parent the sweep keeps is by construction already
under the destination.

Three consequences worth naming. Classifying by reachability is what lets a note
shared with a SIBLING member move instead of halting the run: the sibling is
outside the closing row's reach but under the destination. "Reaches" is the
full downward walk, not `ChildClosure`'s narrower closing subtree — a parent
held out of that subtree by a live parent elsewhere survives the close and is
*still* unlinked, because the done gate counts what the closing row reaches with
no test on the rows in between, so that edge is what would refuse the close.
And a note carries its subtree wherever it goes, so a note with OPEN non-note
work under it refuses rather than moves: relocating that work would take open
decomposition out of the closing row's reach, landing the close over exactly
what the gate had just refused it for (and leaving the cancel cascade alive
what it was told to close). Nested notes are exempt — they ride along by design.

The sweep only ever edits a note's own `child_of` edges; no other row's
parentage moves. Each moved note surfaces in the result's `effects` under
relation `reparented_note`, carrying the parents removed from it, so the caller
narrates the sweep without re-querying.

**`reparent_to`** (`internal/db/reparent.go`) is the single-row counterpart:
named on an `update`, it replaces the row's OWN live `child_of` parents with
the named one, in the same transaction as the rest of the patch and before the
type invariants are checked against final state — a note retyped to task and
reparented in one payload is validated on what it ends up as, not an invalid
intermediate. Unlike `reparent_notes_to`, it moves only the row it's called
on, never a descendant, so it carries none of that sweep's reachability
classification or subtree refusals — no destination-type, ancestor, or
liveness requirement either (a terminal-status destination is accepted; a
live task parented there still trips invariant 2 on its own). Null is
accepted (unlike `reparent_notes_to`) and removes
every parent, leaving the row unparented — the inbox, for a note. A parent
the payload already names is left untouched rather than unlinked and
relinked. The parents actually removed surface in the result's `effects`
under relation `removed_parent`, so a caller that overreached can see it and
re-link.

---

## CLI contract

`cmd/things/` is the entry point (Kong for arg parsing). Output discipline:

- **All commands emit JSON to stdout, errors as JSON to stderr.** The lone
  exception is `prime`, which emits plain text intended as agent system-prompt
  material. `web` (browser dashboard) and `serve` are human-only and absent
  from `prime`.
- **`web` and `serve` run the same server.** `web` opens a browser tab on it;
  `serve` runs it in the foreground without one, for a process supervisor, and
  stops cleanly on SIGINT or SIGTERM. Both bind 127.0.0.1 on port 7717
  (`THINGS_WEB_PORT` overrides) and write a per-database lockfile, so a second
  launch of either doesn't start a second server and exits non-zero (`web`
  opens a tab on the running one first). When the port is held by anything
  else, `web` binds an ephemeral port and prints it, and `serve` exits non-zero
  with an error naming the port and `THINGS_WEB_PORT` (`web.Options.FixedPort`):
  `serve`'s MCP clients have the port in their config, so a server on another
  port would serve none of them. Both
  serve the dashboard (`/api/...` and the SPA) and `/{owner}/{project}/mcp`.
  That path resolves, on every request, to a project configured in
  `config.json` (see Config), and its handler gets the project's scope set.
  A wrong owner or an unconfigured project is a 404 that lists the configured
  projects. `/api` is routed first, so `/api/things/mcp` stays a thing lookup,
  and the SPA's deep links (`/scope/<id>`, `/scope/<id>/thing/<id>`,
  `/thing/<id>`) are untouched.
- **Mutations** (`new`, `comment`, `update`, `link`, `unlink`, `apply`) take a
  JSON payload via `--body`, whose source is one of: inline literal, `@file`, or
  `@-` (stdin). stdin is read only when named explicitly — a
  literal `--body` always wins and never inspects stdin, so an agent shell's
  empty stdin pipe can't trip a source collision. A heredoc piped to `@-` is the
  zero-quoting path for bodies with quotes or newlines. Separately, prose fields
  (`body`; comment `body`) accept `{ "@file": "path" }` as a field value to store
  that file's raw contents — a goal's `outcome`/`verification` are literal
  strings only, no `@file` sentinel support yet.
- **Stdin and stdout are JSON Lines (JSONL)** — one object per line, N input lines → N output
  lines, positionally aligned. A per-line failure is emitted as
  `{"error":…,"input":{…}}` on that line; the others still process and the
  process exits non-zero if any line errored.
- **Singular fast path:** a positional id (or source/target for link/unlink)
  applies to a single payload line; supplying both positional and in-payload ids
  is an error.
- **`apply`** runs op-tagged JSON Lines as one transaction, with `$ref` handles so a
  later op can reference a thing created earlier in the same batch.
- **`list`** takes a literal JSON `--filter` (no file/stdin polymorphism — filters
  are small inline payloads). Output is JSON Lines.
- **Prefix resolution** (`GetThingByPrefix`) matches the shortest unique id
  prefix and reports ambiguity. It also resolves the `reparent_notes_to` and
  `reparent_to` destinations, so those fields take a prefix like any other id
  position — and in an `apply` batch, a `$ref` too.
- **`reparent_notes_to`** is an `update` payload field (so `apply`'s `update` op
  carries it too), not a command: it sweeps the row's open note descendants onto
  a named plan in the same transaction as the rest of the patch. Semantics are
  in the closure section above. It reflects into `things schema update` from
  `db.UpdateParams` like every other patch field; only its description is
  hand-written (`constrainReparentNotesTo`), since reflection gives a bare
  string none.
- **`reparent_to`** is the same kind of `update`/`apply` payload field, not a
  command: it replaces the row's own `child_of` parents with the named one, or
  with none on an explicit `null` (unlike `reparent_notes_to`, which refuses
  null). Semantics are in the closure section above. Also reflected, with a
  hand-written description (`constrainReparentTo`); it's also one of
  `allowNullClears`' fields, unlike `reparent_notes_to`, so the published
  schema types it nullable.
- **`schema`** prints the published JSON Schema (`internal/schema`) of every
  agent-facing command: the input and output of `new`, `comment`, `show`,
  `list`, `update`, `delete`, `link`, `unlink`, `apply`, `tree`, `ready`, and the
  output of `claim`, `release` and `schema` itself. `claim`'s output carries
  `token` on a claim held by token. The MCP tools take their descriptions and
  input and output schemas from these (see MCP server). `schema` itself is
  CLI-only: over MCP each tool advertises its own schemas.

`claim` and `release` write and clear the claim lease described in the identity
model above. `backup` and `scope` (`scope list`, `scope rename`, and `scope delete`)
are documented in the `things prime operating` topic. There is no standalone `stamp`
command — a
verdict is a nested field in the `goals` payload
on `update`/`apply`; likewise, comment removal is a remove-only nested `comments`
array on `update`/`apply`, not a standalone command.

---

## MCP server

This section describes the Go server (`cmd/things`, `internal/web`). The live
server is the TS one (`packages/server`, run by `packages/cli`'s `things
serve`): the same tools, prompts and protocol versions, with
`/{owner}/{project}/mcp` naming the project database `projects/<project>.db`
rather than a `projects` entry in `config.json`.

The Go `things serve` (and `things web`) serve MCP at `/{owner}/{project}/mcp`, one
endpoint per project configured in `config.json` (see Config). The URL is all a
client is configured with: the connection's project comes from the path, and
the caller's identity from the protocol. Nothing is read from the client's cwd
or git repo.

**Protocol.** MCP 2026-07-28 (`mcpProtocolVersion`), and 2025-11-25
(`mcpLegacyProtocolVersion`) beside it for clients that don't speak 2026-07-28
yet, such as pi, both over Streamable HTTP. A 2026-07-28 request is stateless:
no `initialize` and no `Mcp-Session-Id`. It carries its protocol version and
`clientInfo` in `_meta`, and the `MCP-Protocol-Version`, `Mcp-Method` and
`Mcp-Name` headers. `newMCPHandler` serves it with go-sdk's
`StreamableHTTPHandler` (`Stateless`, `JSONResponse`), which builds a server
per request (`newMCPServer`), so a request needs no state from an earlier one.
A 2025-11-25 client starts with `initialize`, the only request that carries its
`clientInfo`, so that protocol is served statefully: a second go-sdk handler,
one per project, opens a session on `initialize` with a server built for the
project, and the requests that follow name it in `Mcp-Session-Id`. go-sdk reads
`clientInfo` from the session's `initialize` params for those requests. A
session is unknown (404) at another project's URL, idles out after
`mcpSessionTimeout` (24 hours), ends on a `DELETE`, and is lost when the server
restarts. The server offers no event stream: a `GET` is 405. Both protocols
serve the same tools, prompts and instructions, and `server/discover` lists
both versions. `mcpProtocols` sends each request to one handler: an
`initialize` for 2025-11-25 or a request with a session to the project's
session handler, a request whose `MCP-Protocol-Version` is 2026-07-28 to the
stateless one. It answers everything else with a JSON-RPC error naming both
versions: an `initialize` for any other version, a request with neither the
version header nor a session, a 2025-11-25 request without a session, and a
request naming another version.

**Routing.** `web.Projects.Resolve` maps the path's owner and project to the
configured project on every request; a wrong owner or unconfigured project is a
404 whose error lists the configured `owner/project` paths. The resolved
`web.Project` rides the request context (`web.ProjectFromContext`). Its scopes
are the connection's whole scope: `list`, `tree` and `ready` query them, `new`
stamps them, and no tool takes a project argument. `new` and `apply`'s `new`
ops don't take `scopes` either: the tools' input schemas drop it, and a call
that sends it is refused with a validation error naming the field
(`refuseScopes`). `tree` on a root outside the project is refused as on the
CLI, but the error says the connection works only in its project rather than
naming the CLI's `--project`/`--all-projects` (`caller.outsideProject`).
Things addressed by id resolve anywhere in the store, as on the CLI.

**Tools.** One tool per agent-facing command (`mcpTools` in
`cmd/things/mcp_tools.go`): `new`, `comment`, `show`, `list`, `update`,
`delete`, `link`, `unlink`, `apply`, `tree`, `ready`, `claim`, `release`.
`schema` has no tool, since each tool advertises its own input and output
schemas. A tool's input is one JSON object holding what the CLI takes as
positional arguments, flags and `--body` payload (`apply` takes its ops as an
`ops` array), validated against an input schema built from the command's
published schema; its description is the command's `schema` description. Each
call runs the command's own `exec` with a `caller` for the request
(`mcpCaller`) and returns what it printed as one JSON object, both as
`structuredContent` and as the same JSON in a text block for clients that
ignore `structuredContent` (`mcpTool.result`). A command that prints one JSON
line (`new`, `comment`, `update`, `delete`, `link`, `unlink`) returns that
line. A command that can print several (`show`, `list`, `tree`, `ready`,
`apply`, `claim`, `release`) returns `{"items":[...]}` whatever the count, so a
tool's result shape doesn't depend on how many results there are. The
`outputSchema` (`toolOutput`) is the command's published schema for one output
line, or an object whose `items` hold them. A failure is a tool result with
`isError` set carrying the CLI's error JSON as text, with no
`structuredContent`. Each tool has a `title` and annotations: `readOnlyHint`
on `show`, `list`, `tree`, `ready` and `prime`; `destructiveHint` on `delete`
and `apply` (which can delete); `destructiveHint: false` on the other writes.
`{"@file": path}` is refused over MCP (`schema.WithoutFileRefs`): it would read
the server's disk, and a model writes JSON directly with no shell quoting to
avoid.

**Identity.** Writes are recorded as `mcpActor(clientInfo)` (name/version, or
`unknown` without one) with no session, through `db.WithIdentity` (see Identity
model). That holds on both protocols: a 2025-11-25 request's `clientInfo` is the
one its session's `initialize` sent, and the MCP session is not recorded. Claims are held by token: `claim` returns `token`, `claim` with the
token re-claims, `release` with it releases only what it holds, and `release`
by id alone drops any claim.

**Instructions.** The `server/discover` result's `instructions`, and the
`initialize` result's for a 2025-11-25 client (`addMCPInstructions`,
`renderMCPInstructions`), are the MCP header (see Setup & asset delivery, the
two copies of the prime text), then a context block naming owner,
project and agent. Claude Code keeps only the first 2,048 characters of a
server's instructions (`mcpInstructionsLimit`), so the header is short enough
for all of it, context block included, to arrive: it says what things, types,
goals, the frontier and claims are and which tool does what, and leaves input
and output shapes to the tools' schemas and the detail to the `reference`
topic. `TestMCPInstructionsFitClaudeCode` holds it to that. The
`server/discover` result is marked `cacheScope: private`, since it names the
caller.

**Prime tool and prompts.** The `prime` tool (`addPrimeTool`) takes a
`topic` and returns it rendered for MCP and for the harness `clientInfo` names
(`mcpHarness`: a `clientInfo` name in `prime.Harnesses`, so `claude-code` or
`pi`, else none), with configured values (models,
`after_task`, `after_run`) from the server's `config.json`. It has no output
schema and returns text only: a client that finds `structuredContent` gives the
model that instead of the text, which would turn a Markdown procedure into one
JSON-escaped string.
The procedures a human starts are MCP prompts
(`mcpPrompts`): `execute` (topic `executing`, argument `ids`, comma-separated),
`planning` and `triage`. Claude Code shows them as `/mcp__things__execute`,
`/mcp__things__planning` and `/mcp__things__triage`. pi has no MCP prompt
support, so for pi the instructions say its things skills start them instead
(`/skill:things-execute <ids>`, `/skill:things-planning`,
`/skill:things-triage`; `headerFills`). An agent loads every other
topic (`implementing`, `goal-verification`, `delivery-review`, ...) with the
`prime` tool.

**Writes from browsers.** The MCP path and the status endpoint go through
`guardWrites`: a write a browser sends from another site is refused 403
(`cross_origin`), and a write without `Content-Type: application/json` is
refused 415, except a `DELETE` with no body, which is how a 2025-11-25 client
ends its session and carries no `Content-Type`; it still gets the cross-origin
check. A request with no `Origin` or `Sec-Fetch-Site` (an MCP client, curl)
isn't from a browser page and passes.

This repo's own Claude Code agents use MCP only. The checked-in `.mcp.json`
names the live TS server, `http://127.0.0.1:7720/md/things/mcp`, and the
checked-in `.claude/settings.json` disables the `things` plugin and denies Bash
calls to the installed CLI. A branch is exercised on a dev store: `mise run
serve-dev` serves the TS server from source at
`http://127.0.0.1:7719/md/things/mcp`, the URL the checked-in `.mcp.dev.json`
names for a test session to pass with `--strict-mcp-config --mcp-config
.mcp.dev.json`, and `bin/things-dev serve` serves the Go server at
`http://127.0.0.1:7718/md/things/mcp` (AGENTS.md, Running).

---

## Setup & asset delivery

`things setup <agent>` wires the tool into an agent harness. The assets it
delivers — the discovery skills, the Claude Code plugin
(`.claude-plugin/` + `harness/claude-code/`), and the pi extension (`harness/pi/`:
package.json + index.ts + the resolved skills and skills-mcp trees) — are baked into
the binary with `//go:embed`, so setup works from a machine with no repo checkout.
A mise task (`embed-assets`) stages exactly those dep-free files into the gitignored
`cmd/things/embedded/` before `go build`. The SPA embeds differently — in
place, with no copy: the
SolidJS frontend source lives at the repo root in `web/`, which is itself a Go
package (`webassets`) that embeds its own built output via `//go:embed all:dist`.
`web-build` runs the Vite build into `web/dist`, and `internal/web` imports
`webassets` to serve it. That path is what ships; it is not the path to develop
on. `mise run web-dev` (`scripts/web-dev`) is the iteration loop: a vite dev
server for `web/src`, proxying `/_/` and each project's `api` and `mcp` to the TS
server (`things serve` from source) it starts on the dev store, so an edit
reaches the browser with no Vite build and no restart. This mirrors `prime/`, which embeds its own committed
files in place. `node_modules` is never staged (Go embeds only `dist`). `mise setup` bootstraps a fresh worktree
by running `web-build` and `embed-assets` so `bin/things-dev` serves the real SPA and
bakes the setup assets.

The skills themselves are not hand-written per-harness files. Each `SKILL.md` is a
thin pointer to a `things prime <topic>` topic, where the live procedure lives in
the binary. A single manifest (`prime/manifest.json`) plus a Go generator
(`scripts/skillgen`) emits one per-harness skill tree per build into
`dist/skills/<harness>/`; `embed-assets` runs the generator before staging. The
generator handles the only per-harness differences that are file concerns: the
skill directory name and the `--harness` flag baked into the pointer. Claude Code
gets bare-named dirs (`execute/`, `planning/`, …), invoked `/things:execute` under
the plugin's `things:` namespace; pi gets `things-`-prefixed
dirs (`things-execute/`, …). A skill that lists a harness in `mcp_harnesses`
also renders into `dist/skills/<harness>-mcp/` under the same directory name, as
a pointer to the MCP server's `prime` tool instead of the CLI. Only pi has one:
its extension registers `skills-mcp/` in place of `skills/`, and injects no CLI
prime, for a project whose `.pi/mcp.json` names a `things` server. The `execute` skill maps to
the `executing` prime topic. That topic appends a `--harness` fragment for
harness-specific orchestration guidance and renders the resolved model tiers (one
section, with the policy for picking between them), the `after_run` prompt in its
Finish pass, and the harness-preserving `implementing` command. `implementing`
renders its resolved `after_task` prompt as a step after validation. Both branch
on what is configured (a Mustache section, `{{#afterTask}}`, in the
`.md`): a configured value renders its concrete instruction where it applies, an
unset one renders nothing — the prose never narrates an absence or tells the
agent to check whether something is configured. `planning` substitutes a static
value into its own sentences rather than appending a section below them: it
names the tool a proposal is put through at each point it tells the agent to
make one. Every other topic renders the same for every harness.

The prime text has two copies while projects move from the CLI to MCP. The MCP
server (the TS server, `packages/server/src/prime.ts`) renders the Mustache text
in `prime/`. Its header and topics name operations (`ready`, `claim`, `update`
with a goal stamp) and write a call as the operation and its JSON input, such as
`show {"ids":["<id>"],"fields":"all"}`. `prime/partials/` holds the text more
than one file uses: who holds a claim (the token `claim` returns), and the
footer appended to each topic saying how to make a call. The `reference` topic
holds the detail the short MCP header leaves out. The instructions are the
header plus a context block naming the owner and project, fixed per project.

`things prime` renders `prime/cli/` (`prime.CLIFS`, `prime.CLITopics`), a
frozen copy of main's header, topics and fragments from before the MCP rewrite,
through `renderCLITopic`, which renders them the way main did: CLI commands and
`--body` payloads, the harness fragments, and the configured values above. The
Claude Code plugin's SessionStart hook and the pi extension run bare `things
prime`, and the skills run `things prime <topic>`, so a project still on them
reads what it read before the MCP server landed, and moves to MCP when it gets
an MCP config. `TestPrimeCLIMatchesMain` pins the output to golden files
captured from main's build (`cmd/things/testdata/prime_cli/`), with no harness
and each harness, and with models and hooks configured. Prime changes go to the
MCP text only. The copy is deleted when the CLI's agent commands are removed.

`ensureAssets` materializes the embedded tree into `~/.local/share/things/plugins`
(its destination is a parameter, so tests drive it into a `t.TempDir()`), which the
Claude Code setup installs from. pi reads the embedded tree directly — see its
bullet below — so it skips this staging dir.

- **claude-code** — `claude plugin install` consumes the materialized plugin dir.
  Claude distribution is plugin-only; a plain-skills install (dropping `SKILL.md`
  dirs into `~/.claude/skills/`) is rejected, not offered as a co-equal path. The
  plugin's `harness/claude-code/hooks/hooks.json` carries the SessionStart hook that
  fires `things prime` every session, and a plain skill cannot carry a hook — so a
  skills-only install silently loses auto-prime. Plugin skills are already namespaced
  slash commands (`/things:execute`), so plain-skills would add no slash-command
  benefit, only a degraded un-namespaced (`things-`-prefixed) duplicate without the
  prime hook. The plugin is the strict superset.
- **pi** — the extension is *copied* (not symlinked) straight from the embedded
  tree into `~/.pi/agent/extensions/things/`. pi auto-discovers any subdir of
  `~/.pi/agent/extensions/` that has an `index.ts` and a `package.json`, so
  dropping the tree there registers it — no `pi install`, and steady-state setup
  makes no settings.json mutation. setup does `os.RemoveAll` then `os.CopyFS` on
  every run, so no stale file from a prior install survives. The tree ships
  dep-free (package.json, index.ts, and the resolved skills tree, no node_modules
  — pi resolves its own SDK peer dep at load). Auto-discovery does not honor `package.json` `pi.skills`, so skill
  registration lives in `index.ts`: a `resources_discover` handler returns each
  `skills/<name>/SKILL.md` next to the file as a `skillPath`. Those skills carry
  pi's `scope:"temporary"` (re-discovered each launch, enable/disable not
  persisted) — they ride with the extension, leaving no settings entry to go
  stale.

Copying everywhere rather than symlinking live repo source costs nothing in
practice: every harness re-reads skills and `prime` at session start, so picking
up an edit needs a restart anyway — during which a re-copy is free.

---

## Project resolution

A "project" is not a row — it is a scope, a typed `kind:value` id stored on the
`things.scopes` column and used as the query-time boundary for `list` / `ready` /
`tree` and stamped onto new things. One classifier (`project.Classify`) assigns
the kind from a bare value — leading `/` → `path:`, else contains `/` → `git:`,
else `project:` — so the kind is always recoverable. A git remote is normalized
first (ssh/https/scp forms of the same repo collapse to one value).

Resolution (`internal/project`) returns the *set* of scopes for the current
location:

- `$THINGS_PROJECT` is an exclusive pin — when set, it is the only scope. A typed
  `kind:value` id is kept verbatim; a bare value is classified by shape (this is
  also how non-repo automation and tests pin a boundary).
- Otherwise the union of `project:<name>` from a `.things.toml` (`project = "..."`,
  walking up from cwd) and `git:<remote>` from the normalized `origin` remote — one,
  both, or neither. A thing in a named repo carries both.
- Neither resolves → a loud error; the tool never guesses a boundary.

---

## Config

Two optional files have different scopes:

- **`.things.toml`** is per project. It currently carries only `project = "..."`,
  the boundary override for non-repo directories.
- **`config.json`** is per install. It lives in the storage directory resolved
  by the release precedence above, beside an exact database selected by `--db`
  or `$THINGS_DB`, or under mandatory `$THINGS_ISOLATED_DIR` for a source build.
  No default file ships; a missing file is an empty config.

`config.json` configures execution models and prompt hooks:

```json
{
  "models": {
    "small": "provider/small-model",
    "standard": "provider/standard-model",
    "large": "provider/large-model"
  },
  "hooks": {
    "after_task": "Run the per-unit review",
    "after_run": "Review the combined final diff"
  },
  "harness": {
    "pi": {
      "models": {"standard": "provider/pi-standard"},
      "hooks": {"after_task": "Run the pi review workflow"}
    }
  }
}
```

The top-level `models` and `hooks` values are global. `harness.<name>` overrides
merge per key: naming `pi.models.standard` replaces only `models.standard` for
pi, while `small`, `large`, and every hook still fall through to their global
values. Supported harness names come from `prime.Harnesses` -- `claude-code`
and `pi` -- and are validated when an execution topic consumes config.

Pointers in the Go shape distinguish absence from an explicit empty string. Both
render as unset, but empty has override semantics: an empty harness value
suppresses the corresponding global. An unset model tier reads as the session
model in the tier list (with no tier configured the section is one line: spawn
on your session model); an unset `after_task`/`after_run` renders no step at that
checkpoint, while validation remains mandatory. Configured model IDs must fit on one line. Hook
prompts render verbatim inside `<after_task_prompt>`/`<after_run_prompt>` tags.

`owner` and `projects` route the Go server's `/{owner}/{project}/mcp` path
(`things web`/`things serve`). The TS server reads `owner` and ignores
`projects`: its projects are the databases in `projects/`.

```json
{
  "owner": "md",
  "projects": {
    "things": ["git:github.com/michaeldwan/things", "project:agent-tasks"]
  }
}
```

`owner` defaults to `$USER`. Each project name maps to the typed scope ids
(`kind:value`, as stored on things) that make up the project. Owner and project
names are single path segments of letters, digits, `.`, `_` and `-`; `api` and
`_` can't be owners. A project needs at least one scope id. The server warns
at startup about a configured scope id that no thing carries.

Loading config is read-only. Parsing is strict and consumes exactly one JSON
value. `{}` and `null` are both empty configs; a blank or whitespace-only file is
invalid. Unknown fields, trailing JSON, unsupported harness overrides,
multiline model IDs, and an invalid `owner` or `projects` entry are rejected.

Only `implementing` and `executing` resolve storage and load `config.json`.
Bare `prime` and every static topic stay store-independent. For those two
execution topics, a source build requires `$THINGS_ISOLATED_DIR` exactly as the
storage rules above specify.

Environment: `$THINGS_DIR` (canonical local storage directory), `$THINGS_DB`
(short-term exact DB-path compatibility), `$THINGS_PROJECT` (boundary override),
`$THINGS_ISOLATED_DIR` (mandatory source-build store), and the session id read
from the harness (`CLAUDE_CODE_SESSION_ID` / `THINGS_SESSION`) for change
provenance. The global `--db` flag is the CLI form of the same temporary exact
DB-path compatibility.
