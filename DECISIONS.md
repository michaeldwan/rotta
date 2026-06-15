# Decisions

Durable record of design decisions whose rationale would otherwise live only in
the task DB. Per the scratchpad philosophy (`AGENTS.md` → "the DB is a
scratchpad, not an archive"), when terminal work is purged from `things` its
*reasoning* lands here so a future session can't re-litigate a settled call
without seeing why it was settled.

These entries were extracted on 2026-06-14 during the pre-merge purge of 56
terminal records. They capture the "why-not" and the framing evolutions — the
things `MODEL.md` / `ARCHITECTURE.md` / `docs/sync.md` state the *outcome* of but
not the *path to*. Implementation detail is deliberately absent: that's the code
and `git log`.

---

## Sync

**The full wire-version forward-migration chain was deliberately thrown away, not postponed.**
A complete v3→v5 wire-lift chain (decode seam, per-version pure `Snapshot→Snapshot`
lifts mirroring migrations 013/014/016, a lift registry, integration coverage) was
specced in detail, then *cancelled* in favor of `things sync run --reset-remote`.
Rationale: this machine is the only writer and the sole consumer is the sync
remote, so re-baselining at the current wire version beat building retroactive
lifts. The lift machinery is to be built **with its first real version bump
(v5→v6), proven by a real caller — never speculatively.** `docs/sync.md` states the
forward-mapping *contract*; this is why the chain itself doesn't exist yet.

**Wire-version bumps are decoupled from DB-migration numbering — and migration 016 is the cautionary tale.**
016 normalized wire-visible `scope` values *without* bumping `WireSchemaVersion`,
the exact failure the forward-mapping contract now guards against (a pre-016 v5
remote reads `remote==local`, runs zero lifts, never normalizes). The bump trigger
is **wire-visibility of a value change, not migration count.**

**Comments sync uses LWW + tombstone, not append-only.**
The first cut specced the append-only (changes-table) template and was corrected
mid-plan: a comment retraction mutates `deleted_at` on an existing row, which an
append-only log cannot propagate. So "comments are effectively create-only, why
not sync them append-only?" has already been answered — no.

## Model

**`things.type` is frozen to `work`-only rather than dropped, on purpose.**
Dropping the now-constant column would force a `things` table rebuild entangled
with the (separate, unfinished) sync-decoupling work. Freezing the enum already
makes a comment-as-`things`-row unrepresentable at the validation boundary, so the
full column drop is a fast-follow gated on sync-decoupling, not a loose end.

**Comments went to a standalone table directly; the interim `thing_id`-column half-measure was rejected as a trap.**
Adding a `thing_id` column to `things` for comments relocates the home (edge →
column) but leaves the entire polymorphic-record validator family standing and
forces the join rewrites to be done twice. The standalone table was chosen over
the cheaper-looking intermediate for that reason.

**Multi-home comment collapse uses lowest-common-ancestor, deliberately over-broadening rather than under-reaching.**
Real data forced it: 5 of 22 comments were multi-target, 2 on sibling pairs with
no lossless single home. LCA homes them on the parent plan (over-reaches to extra
done siblings, invisible in practice) instead of dropping the connection silently.
Standing signal: ~23% of comments were authored multi-home despite the one-home
premise — watch whether that recurs.

**The outcome gate fires on advancing to `planned`, `active`, OR `submitted` — broader than "planned-only."**
Decided during implementation against the ticket's literal wording: an outcome is
required to advance *past `observed`* at all, closing the observed→active bypass
that would otherwise slip outcome-less work into `ready`. `MODEL.md` says "outcome
non-empty at planned"; the enforcement is broader and the bypass is why.

**`subtype` is named to generalize, and carries zero semantics by design.**
Chosen over `kind`/`class` (provisional vocabulary from when notes were the only
user). The v1 column shipped *with* a compiled per-type allowlist; the later
type-collapse tore the allowlist out entirely — subtypes became behavior-free
reading aids validated only as non-empty strings, because they carry no semantics
so an allowlist buys nothing. The allowlist was built, then deliberately removed.

## Provenance

**Session identity is read from the harness env, never process-generated.**
A per-process suffix was proposed and found unworkable: every `things` invocation
is a fresh process, so the suffix changes per command. Identity comes from
`CLAUDE_CODE_SESSION_ID` / `THINGS_SESSION`. Subagents inherit the parent's
session id (plus `CLAUDE_CODE_CHILD_SESSION=1`) and thus stamp the *same* session —
acceptable because pickup's auto-attach falls back to worktree match.

## Surfaces

**TUI investment is intentionally ripped, not abandoned by neglect.**
A four-phase list-first TUI redesign shipped, then all further TUI work (including
a `bubbles/list` refactor that would have killed a real class of width-math bugs)
was cut per the POSITION.md rip list: **no further TUI investment until the pain
recurs with fresh evidence.** A future session eyeing the hand-rolled `tree.go`
should know the cleanup was a decision, not an oversight.

**"Fix the tool, not the prose" — precedent: heredoc pretty-printed JSON.**
A documentation-label tweak shipped to steer users away from pretty-printed JSON in
heredocs; the same wall was hit within ~12 hours. Conclusion: doc fixes don't reach
muscle memory, and the parser was made JSON-tolerant (streaming `json.Decoder`)
instead. Concrete precedent for preferring a structural fix over a prose workaround
when the same friction recurs.
