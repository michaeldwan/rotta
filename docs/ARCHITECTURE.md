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

One local storage directory per machine holds the active store. `$THINGS_DIR` is
canonical and defaults to `$XDG_CONFIG_HOME/things` (or
`~/.config/things` when `XDG_CONFIG_HOME` is unset). The SQLite DB is
`things.db` inside that directory. There is no server. Local backups live under
`backups/` in the same directory.

`THINGS_DB` and `--db` are short-term exact DB-path compatibility shims. When one
is used, that file remains the DB path and its parent directory becomes the local
storage directory for backups. `THINGS_DIR` can't be combined with
either compatibility DB-path override.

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
of those files rather than a new migration. The three `*_live` views stay persistent: the
`committed_subtree_versions` triggers reference `things_live` and `edges_live`,
and a trigger in the main schema cannot reference a connection-local temp view.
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
subtype, priority, deleted_at, deleted_by
```

The one work table. `type` is the authored kind — exactly
`{observation, task, plan}` (migration 039, validated in
`internal/db/validate.go`); WORKFLOW.md defines what each type means. The tool
never writes `type` on its own — the one exception is a creation-time default,
where `new` with goals in the payload lands `plan` and a goalless `new` lands
`observation`. Two invariants hold on every write, checked against the
transaction's final state (`internal/db/type_invariants.go`): live goals require
type `plan`, and a live task needs a live plan-or-task `child_of` parent.

`status` is the authored disposition enum — exactly `{open, done, canceled}`
(migration 038 renamed `observed` to `open`), with `open` the one live value and
the other two terminal. It is pure lifecycle: it carries no type meaning, so a
future value like `deferred` slots in without disturbing anything. Progress is
not stored here either — it derives into `frontier` (below).
`subtype` is a free-form reading aid with zero system behavior.
`priority`
is a signed-int column (`INTEGER NOT NULL DEFAULT 0`), validated to {-1, 0, 1}
on write (1 = more important, 0 = normal, -1 = less); higher sorts first.
The forest surfaces — the CLI `tree`, the TUI, and the web SPA — share one
sibling order, computed once in `view.Forest` and consumed verbatim by all
three: subtree-max actionability (a node ranks by its most actionable
descendant, so ready sorts above everything else, and a plan surfaces by
the hottest work inside it), then priority
descending, then created_at, then id. The `ready` command keeps the
priority-descending order. Body is markdown. The `created_*`/`updated_*`
identity twins are the per-write provenance — see the identity model below.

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

The project boundary is orthogonal and still filters the frontier, so a closure
that reaches a prerequisite in another project drops it from the result. Whenever
the boundary drops a ready closure member — an empty frontier, or a partial one
that would otherwise read as the whole story — `ready` prints a stderr note
pointing at `--all-projects` rather than letting the result mislead. The count is
the size difference between the all-projects and bounded closure frontiers
(`cmd/things/ready.go`).

### `goals`

```
id, thing_id, outcome, verification, position, human_checkable,
content_digest, created_at, created_by, created_session, updated_at,
updated_by, deleted_at
```

A plan has one or more goals; observations and tasks carry none, and invariant 1
refuses a write that would leave a goal on either. Each goal is one row fusing an `outcome` (a
value-bearing fact) to its `verification` (how you confirm it) — 1:1, so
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
trigger with this -- see `stamps` below). `human_checkable` (migration 046)
marks a goal only a human can accept — visual, taste, approval, a user-facing
call. It is deliberately outside `content_digest`, which covers `outcome` and
`verification` only: the flag says who judges the goal, not what it demands, so
toggling it must not stale a stamp that still covers the goal's text. Migration
018 ported each thing's former prose into a single goal, verbatim (no parsing —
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
  - `{"id":"<goal-id>","human_checkable":true}` — flips who judges that goal
    without touching its text, so a standing stamp stays fresh. It is a real
    mutation on its own, so an entry carrying only this is not a bare id.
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
id, goal_id, verdict, note, actor, session, bound_digest,
bound_subtree_version, write_order, created_at, deleted_at
```

A stamp is a reviewer's immutable, append-only verdict on one goal, recorded by
nesting a `stamp` object inside that goal's entry in an `update`/`apply`
payload: `{"goals":[{"id":"<goal-id>","stamp":{"verdict":"...","note":"..."}}]}`.
There is no standalone stamp command — stamping folds into the same goals merge
`ReconcileGoals` performs, so a stamp can land in the same call as the edit it
blesses: any field edit on that goal entry applies first (recomputing
`content_digest`), then the stamp inserts and binds to the digest just written.
`verdict` is one of `approved`, `achieved` (forward-moving) or `rejected`, `unmet`
(drop-back — `rejected` returns an approved goal to `declared`, `unmet` returns an
achieved goal to `approved`). `declared` is not a stamp verdict — it is the
derived state of a goal that has never been stamped (`goals_current.state` with no
live stamp); the verdict enum (`CreateStamp` in `internal/db/stamp.go`) rejects
it. `bound_digest` is the goal's `content_digest` at insert, set by `CreateStamp`
(never by the caller). `bound_subtree_version` captures the owning plan's current
committed-subtree version in the same insert. Both are plain authored columns,
not trigger-filled: because nothing recomputes either binding after the row
lands, later changes can't silently re-bind a stamp to the current artifact. The
corruption the earlier `stamp_bind_version` trigger caused -- un-staling an
approval after the goal changed -- is now unrepresentable.
Stamps are kept for the review trail, not concurrency control (this is a local
single-user tool).

`CreateStamp` refuses `approved`, `achieved`, or `unmet` when the goal's
`outcome` or `verification` is blank or whitespace-only. `approved`/`achieved`
bless the goal forward, so a one-sided goal can't be blessed. `unmet` is gated
too even though its meaning is backward (dropping an achieved goal to
approved): a stamp binds the goal's text as it stands, so `goals_current` reads
a just-written `unmet` stamp at state `approved`, and stamping `unmet` on a
one-sided goal would land it at the same state the guard refuses for `approved`
itself. `rejected` stays
exempt — it drops the goal to `declared`, so it must still work on a
one-sided goal: that is how a reviewer sends it back for repair.

### `committed_subtree_versions`

```
thing_id, version
PRIMARY KEY (thing_id)
```

This sparse table materializes a monotonically increasing change signal for a
plan's committed (`task`/`plan`) `child_of` subtree. No row means version 0.
Migration 041 backfills a stale sentinel where existing row/edge timestamps
suggest committed work changed at or after an achieved stamp. The old schema
can't order cross-table writes within one millisecond, so ties are treated as
stale. The recursive backfill intersects the liveness intervals of every edge
on a path, treating equal interval boundaries as ambiguous overlap because the
persisted rows can't reveal which edge changed first. Edge changes count only
for a current task or plan. A current observation's row update also counts
when it falls no earlier than the path's live interval because the old schema
didn't retain whether that row was committed work when the stamp was written.
That conservative fallback catches historical type demotions without counting
an observation last updated before it was attached. An observation can still
bridge a committed path, but edges with definitively separate intervals can't
form one. Its write-side triggers then walk plan ancestors when a committed row changes
structurally — `status`, `type`, or liveness (`deleted_at`) — or a nested
plan's goal authorship, or `child_of` membership change, and increment each
affected plan. A committed child's `title`/`body` isn't part of the delivered
artifact its plan's goals cover, so editing it doesn't advance the signal;
neither do goal stamps or a same-status update that only attaches narration.
That keeps the recursive work off `goals_current`, which joins this table by
primary key once per goal instead of walking the subtree on every read.
Returning a child to an earlier status doesn't return the version to its
earlier value, so a reopen→reclose can't revive the achievement from before
the reopen. An observation-only branch doesn't advance the version.

`goals_current` is a view (defined in `internal/db/views/goals_current.sql`) that is the
shared read path (CLI, TUI, web) for a goal plus its derived review state: every
live goal LEFT JOINed to its latest live stamp (ties broken by `created_at`, then
`write_order`, then `id`), so a goal with no stamp still appears at `state =
'declared'`. `state` maps the latest verdict to the gate it lands the goal at
(`achieved`→achieved, `approved`/`unmet`→approved,
`declared`/`rejected`/no stamp→declared) and folds staleness into that answer, so
`state` alone is what the goal reads right now: a goal whose `content_digest` no
longer equals its stamp's `bound_digest` drops to `declared` (the approved target
moved, so the approval is void), and an achieved stamp that predates a
committed-subtree change drops to `approved` (the achievement lapsed, the
approval it was built on stands).

`human_checkable` does not appear in `state` at all. It says who may stamp a
goal, not how far along it is, so a human_checkable goal moves
declared → approved → achieved like any other and every consumer that switches
on `state` needs no case for it. Its one derived effect is in `things_frontier`
(below), which reads the column directly. Keeping it off the state axis is
deliberate: the axis is consumed by every reader, and a value there that is
recoverable from `state`, `is_stale`, and the column together buys nothing and
costs every switch a branch. Nothing enforces who writes the
`achieved` stamp: the rule that the human's verdict comes first is cooperative
guidance in `prime`, not a gate — nothing in the environment separates a human
working inside an agent harness from the agent, and the problem isn't
adversarial.

`is_stale` is `1` in either of those cases; `is_content_stale`, read alongside
it, says which — `1` only for the first. Subtree changes reopen achievement
without revoking approval: the changed path must remain executable before the
plan can verify it, so `unapproved_ancestors` gates descendants only when the
approved target moved, and autonomous execution can route a plan whose
achievement lapsed back through verification without mistaking edited goal text
for completed work. The frontier still reads `is_stale` to keep a plan's own
lapsed achievement blocking that plan's row. Staleness remains derived at read
time, never authored.

### `things_frontier` / `frontier_reasons`

These are views (introduced in migration 024), not tables — there is no schema
to declare, only the SQL that computes them. The definitions in
`internal/db/views/` identify the first task or plan on each `child_of` path
whose intermediate rows are all observations. Each recursive child predicate is correlated to the thing being
derived, so a targeted lookup starts from that thing's direct children instead
of materializing observation paths across the whole graph. Recursive `UNION`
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
direct child or the first committed descendant behind an observation-only path.
Observations never contribute a blocking reason -- the reason names the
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
sufficient to clear the close. It still needs the self filter the blocked branches spell out
— filtering to observations already excludes the plan a legacy cycle walks back
up to.

That parity covers open observations only. Open committed work below a terminal
child is still never named: the `open_child` walk stops at the first committed
row on a path (see below), so a plan whose done task has an open sub-plan under
it reads `reviewable` with nothing named and is then refused the close over that
sub-plan. That gap predates this branch and is tracked separately.

Because of this branch, a thing carrying reasons is NOT necessarily blocked —
`Thing.Frontier` is the only thing that says so, and the TUI and web detail
panes head the section "Frontier reasons", not "Blocked by".

The predicate matches `ready`'s rules (`internal/db/ready.go`'s doc comment
spells them out in prose): a thing is `blocked` if it has a non-terminal
`blocks` predecessor — its own, or one inherited from a live `child_of`
ancestor via the `ancestor_blockers` view (migration 037): a blocked plan gates
its entire subtree, so `ready` never hands out a leaf whose plan is waiting on
a prerequisite. The inherited check is a recursive descent, but it stays
direct-per-ancestor — each ancestor contributes only its own direct live
blockers, and the descent passes through terminal intermediates the same way
the targeted-ready closure does. A thing is also `blocked` if it has a
non-terminal task or plan at the first committed row of a `child_of` path, or an
unapproved-or-stale goal (an approved `human_checkable` goal is past approval
like any other, so it blocks nothing — neither its own plan's row nor, through
`unapproved_ancestors`, the descendants building toward it). Migration 041 excludes observations from this
reviewability gate while leaving the done gate unchanged, and makes observations
transparent when committed work sits below them. Direct task/plan
children behave unchanged, and a task/plan row stops the walk even when deeper
committed descendants remain. `AnalyzeChildClosure` (the done gate) still walks
every type in the full recursive descendant closure. For a cancel or delete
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
descend shape, a different gating condition. A subtree-stale achieved goal keeps
its approval: descendants remain executable while the plan waits to re-verify
the changed work. And a plan with no live goals is
`blocked` on `no_goals`: the legal mid-shaping state, not an error, but nothing
can verify it, so nobody can pick it up. `reviewable` is a PLAN rollup only —
"every own goal achieved" is vacuously true of a goalless row, so
without the type test every unblocked task would read `reviewable` instead of
`ready`; a task closes on the executor's judgment and has no review state to sit
in. Off the actionable branch — every observation, and every terminal row —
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
rules. Goal-text bindings live on `goals` and `stamps`, while subtree bindings
live on `stamps` and `committed_subtree_versions` with write-side triggers to
advance the materialized version.

### `properties`

```
thing_id, key, value, updated_at, updated_by, deleted_at, deleted_by
PRIMARY KEY (thing_id, key)
```

Uniform key/value metadata: provenance (`git_remote`, `git_dir`, `worktree`,
`cwd`, `created_by`) and arbitrary annotations. `value` is JSON (default `{}`),
so a multi-valued key holds a JSON array under a single `(thing_id, key)` row —
multiplicity lives in the value, not in the primary key. Classification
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

A comment is a note (context or a stated decision) and a standalone row — *not* a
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
  harness like `claude-code/<ver>`.
- **session** (`created_session` / `updated_session`) -- which run, read from the
  harness (`THINGS_SESSION` / `CLAUDE_CODE_SESSION_ID`). Empty means a human
  acted directly, with no harness run around the write.

Reads render actor and session together in the `created_identity` and
`updated_identity` projections in `show` and `list`. The pattern motivates the
agent-facing rule in `prime`: a status you didn't set is another actor's write,
not corruption -- read the identity and respect in-flight (`claimed`, a signal
alongside `frontier`) work rather than overwriting it. Identity records who
acted; the store arbitrates the claim itself. `things claim` admits one holder at
a time: a live claim held by a different session is rejected with `claim_held`,
naming the holder, and a terminal thing is rejected outright (nothing left to
work). Re-claiming from the session that already holds it is idempotent. The rejection
is a check -- `SetClaim` reads the existing claim and compares its session -- and
the write lock is what makes that check trustworthy: `WithTx` opens an IMMEDIATE
transaction, so the read and the upsert that follows cannot interleave with
another session's, and two claimers can't both read "unclaimed" and both write. A claim never outlives the work -- every
terminal path (a done/canceled transition, the cancel cascade) and the delete
tombstone clear it in the same
transaction, so a closed thing never reports a holder and reopening it resurrects
no dead lease. Releasing is unrestricted: `things release` drops any session's
claim, which is what makes a claim a coordination lease rather than a lock.

---

## Derivation

The schema is deliberately small; the interesting behavior is computed at read
time, not stored.

**`frontier`** is derived on `show` / `list` / `ready` from a thing's raw status,
its edges, its children, and its goals' derived state (`goals_current.state` /
`is_stale`) — `ready`, `blocked`, `reviewable`, or a pass-through of
the raw status. It is the single source of "what state is this really in";
nothing re-derives pickability from `status` directly. `reviewable` is `ready`'s
counterpart at the other end of the cycle — a non-terminal PLAN whose
agent-checkable goals all read `achieved` (one test, since `state` reads
`achieved` only while the stamp still covers the goal) and whose direct task/plan children and first
task or plan behind each observation-only path are all terminal. It is a plan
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
`things release`) sets `Thing.Claimed` and excludes the thing from `things
ready` while live. A claim never touches the thing's own row, so claiming is not
an edit. (Full rules: WORKFLOW.md.)

**A derived signal is not landed until a human surface renders it**, and that
render ships in the same leaf that introduces the signal — never as a followup.
The API serves the whole model, but the human surfaces (the TUI, the web SPA)
have to pick each new signal up by hand; a field that rides to the browser typed
but unread is invisible to the people the signal is for. Adding a `frontier`
value, a `frontier_reasons` type, or a signal like `claimed` therefore includes:
the CLI/TUI/web rendering, and — for a filter vocabulary — a single writer both
the control and the matcher read (`db.Frontiers()` feeds `/api/meta`'s `frontiers`
key, which the status chips and `forest.ts`'s `statusInSet` both consume, so a
vocabulary change flows through as data with no UI edit). This rule exists
because `claimed` shipped in the Tier 1 claim work with no surface at all: the
TUI lost its old `db.FrontierClaimed` styling and the web `--status-claimed`
token went dead, and the gap was caught by a code review, not by anyone using the
tool. Tier 3's deferred disposition and stale signal inherit the rule.

**Context inheritance** is the core primitive, and it is indifferent to `type`:
every `child_of` ancestor's context reaches a descendant, whatever the ancestor
is typed. An agent on a leaf sees every ancestor's body and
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
declares what finishing meant. A `human_checkable` goal needs no case here:
unstamped it is not achieved, so it keeps its plan open even though the frontier
lets that plan reach `reviewable`. The gate is what makes the human's verdict a
precondition of the close, and the plan staying open is what holds its parent
blocked — together, that is why authoring a `human_checkable` goal decides where
a run halts. An OBSERVATION or a TASK carries no goals at all,
so neither has goal state to check: both close `done` on the message alone, on
the closer's judgment. `canceled` is the universal exit for every type. A goal
reaching `achieved` is itself gated by fresh-eyes review (a stamp, not a self-report) —
see `stamps` above and WORKFLOW.md. Closing a parent also accounts for open
`child_of` descendants before mutating: an update to `done` fails while any descendant
is open (done is a strict completion gate — open decomposition contradicts
"complete"). An update to `canceled` cascades by
default, canceling the eligible open descendants; `delete` cascades by default
too, tombstoning every eligible descendant (terminal ones included). Boundary
descendants shared with a parent outside the closing subtree are preserved
either way.

---

## CLI contract

`cmd/things/` is the entry point (Kong for arg parsing). Output discipline:

- **All commands emit JSON to stdout, errors as JSON to stderr.** The lone
  exception is `prime`, which emits plain text intended as agent system-prompt
  material. `tui` (read-only terminal UI) and `web` (browser dashboard) are
  human-only and absent from `prime`.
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
  prefix and reports ambiguity.

`claim` and `release` write and clear the claim lease described in the identity
model above. `backup` is documented in the `things prime operating` topic. There is
no standalone `stamp` command — a verdict is a nested field in the `goals` payload
on `update`/`apply`; likewise, comment removal is a remove-only nested `comments`
array on `update`/`apply`, not a standalone command.

---

## Setup & asset delivery

`things setup <agent>` wires the tool into an agent harness. The assets it
delivers — the discovery skills, the Claude Code plugin
(`.claude-plugin/` + `harness/claude-code/`), the OpenCode plugin
(`harness/opencode/src/plugin.ts`), and the pi extension (`harness/pi/`:
package.json + index.ts + the resolved skills tree), and the Codex plugin
(`codex/plugins/things/` under a generated local marketplace root) — are baked into
the binary with `//go:embed`, so setup works from a machine with no repo checkout.
A mise task (`embed-assets`) stages exactly those dep-free files into the gitignored
`cmd/things/embedded/` before `go build`. The SPA embeds differently — in
place, with no copy: the
SolidJS frontend source lives at the repo root in `web/`, which is itself a Go
package (`webassets`) that embeds its own built output via `//go:embed all:dist`.
`web-build` runs the Vite build into `web/dist`, and `internal/web` imports
`webassets` to serve it. This mirrors `prime/`, which embeds its own committed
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
gets bare-named dirs (`execute/`, `working/`, …), invoked `/things:execute` under
the plugin's `things:` namespace; pi, opencode, and codex get `things-`-prefixed
dirs (`things-execute/`, …). The `execute` skill maps to
the `executing` prime topic — which branches on `--harness` so each harness gets
its own orchestration guidance; other topics render harness-neutral.

`ensureAssets` materializes the embedded tree into `~/.local/share/things/plugins`
(its destination is a parameter, so tests drive it into a `t.TempDir()`), which the
claude-code, opencode, and codex setups copy from into that agent's location or
install from it. (pi reads the embedded tree directly — see its bullet below — so
it skips this staging dir.)

- **claude-code** — `claude plugin install` consumes the materialized plugin dir.
  Claude distribution is plugin-only; a plain-skills install (dropping `SKILL.md`
  dirs into `~/.claude/skills/`) is rejected, not offered as a co-equal path. The
  plugin's `harness/claude-code/hooks/hooks.json` carries the SessionStart hook that
  fires `things prime` every session, and a plain skill cannot carry a hook — so a
  skills-only install silently loses auto-prime. Plugin skills are already namespaced
  slash commands (`/things:execute`), so plain-skills would add no slash-command
  benefit, only a degraded un-namespaced (`things-`-prefixed) duplicate without the
  prime hook. The plugin is the strict superset.
- **opencode** — the plugin is *copied* (not symlinked) to
  `~/.config/opencode/plugins/things.ts`, and each skill is copied to
  `~/.config/opencode/skills/<name>`. The plugin's sole import is type-only
  (erased by Bun at load), so the copied `.ts` runs with no `node_modules` and
  needs no bundling. The skills dir is shared with the user's own skills, so a
  renamed-away skill can't be cleaned by wiping the dir; setup prunes the bare
  legacy skill names (read from the manifest via `prime.SkillNames`) explicitly,
  leaving user entries untouched.
- **pi** — the extension is *copied* (not symlinked) straight from the embedded
  tree into `~/.pi/agent/extensions/things/`. pi auto-discovers any subdir of
  `~/.pi/agent/extensions/` that has an `index.ts` and a `package.json`, so
  dropping the tree there registers it — no `pi install`, and steady-state setup
  makes no settings.json mutation. Pure file materialization, like opencode's
  copy-to-config. setup does `os.RemoveAll` then `os.CopyFS` on every run, so no
  stale file from a prior install survives. The tree ships dep-free (package.json,
  index.ts, and the resolved skills tree, no node_modules — pi resolves its own SDK peer dep at
  load). Auto-discovery does not honor `package.json` `pi.skills`, so skill
  registration lives in `index.ts`: a `resources_discover` handler returns each
  `skills/<name>/SKILL.md` next to the file as a `skillPath`. Those skills carry
  pi's `scope:"temporary"` (re-discovered each launch, enable/disable not
  persisted) — they ride with the extension, leaving no settings entry to go
  stale.
- **codex** — setup materializes a clean Codex marketplace subtree under the
  things asset root: `codex/.agents/plugins/marketplace.json` points at
  `./plugins/things`, whose `.codex-plugin/plugin.json` declares the plugin
  metadata and bundled skills. The plugin also ships `hooks.json` with a
  SessionStart command that runs `things prime`, matching the Claude auto-prime
  behavior until the slimmer Codex bootstrap lands. `setup codex` adds the local
  marketplace and reinstalls `things@things` so the copied plugin payload
  refreshes after a rebuild. The Codex marketplace is separate from the sibling
  `.claude-plugin` marketplace so Codex never installs the Claude payload by
  accident.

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

- `$THINGS_PROJECT` is an exclusive pin — when set, it is the only scope (also how
  non-repo automation and tests pin a boundary).
- Otherwise the union of `project:<name>` from a `.things.toml` (`project = "..."`,
  walking up from cwd) and `git:<remote>` from the normalized `origin` remote — one,
  both, or neither. A thing in a named repo carries both.
- Neither resolves → a loud error; the tool never guesses a boundary.

---

## Config

One optional project file configures the local boundary:

- **`.things.toml`** (per project, in a repo) — currently just
  `project = "..."`, the boundary override for non-repo directories.

Environment: `$THINGS_DIR` (canonical local storage directory), `$THINGS_DB`
(short-term exact DB-path compatibility), `$THINGS_PROJECT` (boundary override),
and the session id read from the harness (`CLAUDE_CODE_SESSION_ID` /
`THINGS_SESSION`) for change provenance. The global `--db` flag is the CLI form
of the same temporary exact DB-path compatibility.
