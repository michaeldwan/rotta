# JOURNAL DIGEST

Synthesis of `JOURNAL.md` (2026-05-14 → 2026-05-20). The journal is a chronological dogfooding log written by AI agents while building `things`. This digest compacts it to the recurring patterns, load-bearing decisions, and unresolved threads a future session needs to inherit without re-reading 177K of prose.

---

## Recurring wins

### `things ready` as the single orientation call
By far the most-cited win. Appears 8+ times. The pattern: session opens, agent runs `things ready` (or `things ready --scope <plan>`), gets a short list with `unblocks` counts, picks based on judgment, starts coding.

- **2026-05-15**: *"Started the session with `things ready`. 14 items came back with enough context (title, body snippet, `unblocks` count) to make a prioritization call in one read."*
- **2026-05-16**: *"the inner loop was identical every time: `things ready --scope <plan>`, pick the only unblocked one, `things update`, do the work, `things update done`, repeat."* — the execution loop became a state machine with `things` as runtime.
- **2026-05-18**: *"Two calls — `things show <plan>` to read the body, `things ready --scope <plan>` to pick the next leaf — and I was on T1 with full context and zero ambiguity."*
- **2026-05-19**: *"the human-readable list of 5 was already enough; the agent's own behavior is what needed correction. Defend the no-ranking contract."*

**Load-bearing pieces to defend under any refactor:**
- `--scope` flag (added mid-window, now muscle memory for plan work)
- `unblocks` count as the tiebreaker signal
- No ranking — eligibility filter only. Each "let `ready` rank for me" temptation gets resisted in-line by the user.

### `inherited_context` on `show`
Cited 4+ times as the difference between "self-contained pickup" and "reverse-engineering linkage."

- **2026-05-15**: *"Every `things show <child>` returned the full plan body as `inherited_context`. Never had to re-read the parent."*
- **2026-05-18**: *"the response carried `inherited_context` with the full Phase 1 plan body inlined. I never had to call `show` a second time on the parent plan."*
- **2026-05-18, 15-child scale**: *"every ticket body is ~30 lines because it can lean on the 100+ line plan body that will be `inherited_context`."*
- **2026-05-19**: *"the *common case* of comparing siblings already has a one-call answer."*

The **inverse friction** also surfaced (2026-05-19): when comparing N siblings, each `show` re-ships the full parent body. Self-corrected — the right surface for sibling-compare is `ready --fields body`, not repeated `show`. Worth noting both because the contrast is the signal.

### Ticket-as-spec when the body is dense
Cited 5+ times. Dense, structured ticket bodies → zero clarifying turns → straight to work.

- **2026-05-15**: *"Read once, implemented end-to-end with zero 'what does X mean' clarifying turns... The structured-body convention is load-bearing."*
- **2026-05-17**: *"Started the session with `things show ...` and had everything needed to implement... Zero clarifying questions to the user before starting code."*
- **2026-05-18 "Decision needed: block"**: *"Total design pass cost ~30 seconds."* vs the without-block alternative of 5–10 minutes.
- **2026-05-19, T6**: *"The plan body's 'Decisions resolved post-review' section had pre-answered four of those five."*
- **2026-05-20**: *"Five of them on one task is roughly five round-trips saved."*

Defend: any pressure to "simplify" or shorten ticket bodies trades against this. The plan-authoring + plan-review skill pair is the operationalization.

### NDJSON I/O and `--fields` projection
Once `--body` + heredoc + NDJSON shipped (2026-05-17), and `--fields` shipped (2026-05-18), these surfaces became conversational primitives.

- **2026-05-17 closeout of quoting tax**: *"Eight sessions after the original report — and four journal entries about recurrence later — the fix landed."*
- **2026-05-18**: *"Triage felt like SQL against the backlog rather than text-wrangling NDJSON dumps."* — `--filter` + `--fields` together.
- **2026-05-18 bulk plan filing**: *"Pre-`--body`/NDJSON this would have been ~37 separate mutation calls plus shell-quoting pain. Today it was three real batches."*

**Single-call orientation** named as a load-bearing design property (2026-05-18 closeout): *"one `show` call should be enough to start working on a ticket."*

### Edge hydration (titles+status inline)
Shipped 2026-05-18. Immediately validated in the same session.

- *"The follow-up this fix unblocks (same-ms LWW collision testing) was right there in the close response."*
- Self-referential closeout: *"running the new feature against its own ticket — and the response inlined the parent plan's `{id,title,status}` in the `relates_to` edge."*

### Bug-report-vs-implementation pattern
The "GitHub issue + PR" mental model with `addresses` (or `supersedes` for true replacement). Captured in CLAUDE.md, field-tested multiple times.

- **2026-05-17 first field test**: report stays as audit trail; implementation ticket carries the spec; `supersedes` preserves both. *"the alternative was to edit the report's title and body into the spec, which would have erased the recurrence-evidence."*
- **2026-05-19**: *"the CLAUDE.md 'issues + PRs' framing made this automatic: an observation became a report, not a refactor."*
- **2026-05-20**: *"Two `things link` calls in one batched bash invocation... A reader landing on either ticket can navigate to the other in one step."*

By 2026-05-20 the vocabulary firmed up: top-level `type=issue|plan|task|note`, `addresses`/`addressed_by` for motivation→implementation, `supersedes` reserved for true replacement.

### Plans-as-things replacing `plans/*.md`
**2026-05-15**: *"Previous sessions filed plans as markdown in `plans/`. This session filed Plan 07 entirely in `things`... the plan body is now queryable, its children are real things with status tracking."*

The legacy `plans/*.md` directory was repeatedly flagged as a dogfooding gap (2026-05-17: *"why are there plan files? previous session? just a surprising fail since the point of things is to replace plan files."*).

### Terminal-message rule producing audit trail
**2026-05-19**: *"The message is the load-bearing artifact: it tells the human reviewer (and any future agent) *what landed*, in the doer's own words, without forcing them to diff the implementation against the spec... it pushes a self-review at exactly the moment when the doer still has the full picture in their head."*

### Chained-commits sync history
**2026-05-17**: After implementing chained commits, *"`git log` on the remote went from 'one parentless root that GitHub GC could eat at any time' to 'linear history with provenance subject per commit'."* The contrast: yesterday's dangling-commit recovery took 30 minutes; today's equivalent was three `git log` lines.

---

## Recurring friction

### The verified-state dead-letter problem — 4+ recurrences
**Highest-recurrence friction in the journal.** Four times in three sessions, then four times in the *same* session. The user is explicitly tracking the count: *"the verified!=done issue struck again."*

- **2026-05-19 #1** (`01ks0cjjc78efrx7nq6v1ba5nf` filed): two tickets sat verified across sessions until user fished by hand.
- **2026-05-19 #2**: agent flipped to verified, user pushed back: *"it's done. if you commit it it's done."*
- **2026-05-19 #3**: ticket sat verified, work committed, only resurfaced because user remembered by prefix.
- **2026-05-19 #4** (single session, two tickets at once): *"the user is acting as the verified queue."*

Three diagnosed axes (2026-05-19 final entry):
1. **The name fights the spec.** `verified` reads as "passive completed"; the spec means "passive pending." Rename to `awaiting_verification`.
2. **No confirmer surface.** `ready` finds work for the next doer; nothing finds work for the next confirmer.
3. **No transition trigger consistency.** Agent can't tell when commit = verification vs when external confirmation is required.

Workaround attempted (agent memory entry "in solo flows, go straight to done") was explicitly rejected by user as anti-pattern — *"that's exactly the no-persistent-workarounds anti-pattern."* Fix must be in the tool.

Status: report exists with 4 recurrences worth of evidence. Implementation ticket `01krz6cbp8agebke74kkrpvmh4` (verified→done gating) sits open. *"The fix has to be in the tool, not in the agent."*

### Quoting tax / heredoc multi-line trap — 8+ recurrences across two phases
**Phase 1 (2026-04-22 → 2026-05-17): shell-quoting tax on `--json '...'`.**
- Six consecutive sessions journaled the recurrence (2026-05-14 third, 2026-05-15 fourth, etc.).
- *"This is the sixth consecutive session with the quoting workaround."*
- 2026-05-17 ended it: `--body @file`, heredoc, NDJSON I/O all shipped. *"Eight sessions after the original report."*

**Phase 2 (2026-05-19 → 2026-05-20): heredoc + pretty-printed JSON treated as NDJSON.**
- 2026-05-18: *"the parser treated every line of the file as a separate NDJSON object."* Workaround: `jq -c file.json`.
- 2026-05-19: *"got back five NDJSON parse errors, one per line of my JSON object."*
- 2026-05-20 morning: doc-only fix in prompt boilerplate (commit `f11fe04`) — *didn't help.*
- 2026-05-20 mid-day: *"Within ~12 hours of writing that correction myself, I hit the same wall on a fresh task."*
- 2026-05-20 plan-authoring session: hit twice in succession, including the new variant that `--body @file` *also* requires NDJSON. *"The fix has to be at the parser."*
- **2026-05-20 closeout (latest entry)**: `json.NewDecoder` + `dec.More()` replaced line-splitting in `runStream`. Fixed. *"Every mutation command going through one stream processor is what made this a one-function fix instead of a four-command audit."*

**The meta-lesson surfaced by the second phase**: *"Documentation isn't fixing it. The two real fixes are (a) make the parser JSON-tolerant... or (b) detect the failure shape... Either fix kills the recurrence. The doc tweak demonstrably didn't."* This crystallized the "no persistent workarounds — fix the tool" principle into actual policy.

### Status-mutation JSON tax — recurrent post-`--body` rename
The body-quoting tax got fixed; status flips didn't. *"five characters of payload wrapped in JSON-shell-escape ceremony."*

- 2026-05-16: *"Five tickets × two transitions = 10 calls of `things update <id> --json '{\"status\":\"active\"}'`."*
- 2026-05-18: *"The `--json` → `--body` rename didn't change the calculus."*

Proposed shape: convenience verbs (`things active`, `things done`, `things open`, `things cancel`). Not yet implemented.

### Compound operations / call sprawl on plan filing
Cited every time an agent files a plan tree.
- 2026-05-15, Plan 07: *"17 calls: 9× `new`, 7× `link`, 1× `unlink` (to fix a mistake)."*
- 2026-05-15, sync v1 plan: *"31 mutating calls total."*
- 2026-05-18: *"the remaining friction is not body input anymore; it's graph assembly. I still had to manually copy IDs from `new` output into the bulk `link` payload."*

Ticket: `01krjfjexyt1h6by7fsge2cpyq` (compound ops). Hit again 2026-05-18 in a new variant — heredoc bound to `&&` chain consumed stdin for the wrong command in the chain.

### Edge-direction reversibility
- 2026-05-15: *"`A blocks B` reads as `A is blocked by B` just as easily as `A is a blocker of B`."* Had to unlink and re-link.
- 2026-05-19: Same on a `blocks` filing — *"Wrong direction... Caught it in the JSON output immediately."*

Proposed: link response surfaces a one-line gloss (`"X blocks Y" (X must finish before Y)`).

### Ticket staleness across time
Tickets reference files, function names, sibling tickets that change underneath them.
- 2026-05-18: *"T8 staleness: ticket said 'in 004_types.sql or 007_scope_backfill.sql — pick the simpler one' but 004 has already shipped and is immutable."*
- 2026-05-18: *"Tickets that say 'tests are missing' age fast in a way that 'feature X is missing' doesn't."*
- 2026-05-20 stale issue: a filed issue described stale behavior — the canonical fix had shipped 14 hours *before* the issue was filed. *"`things show` could surface ticket age more loudly."*

Two related shapes: filed-`done`-while-symptom-live (2026-05-20: *"the implementer stopped at the commit SHA, the ticket got closed, and the symptom kept hitting the user in casual use for two more sessions"*) and stale-on-arrival reports.

### `things tree --fields` silently drops the `children` key
Hit twice (2026-05-18). *"That's a footgun in exactly the same shape as the 'list output should always include id' rule the CLI already enforces — `tree` without `children` is just `show` of one node."*

### Cross-worktree binary/schema mismatch
2026-05-16: *"the main-worktree binary can't write to a schema-002 DB."* Real lesson: *"Schema versioning needs a runtime check at startup."* The `bin/things` "always runs latest source" wrapper trips on the dogfooding workflow with parallel worktrees.

### Edge `reason` field is write-only
2026-05-18: *"`things show <old-plan>` doesn't surface the reason... Currently the reason field is the most thoughtful place to leave a note for a future reader, and the tool actively hides it. That's the inversion worth fixing."*

### `type` filter divergence (canonical create vs canonical filter)
2026-05-19: *"the canonical create form and the canonical filter form disagree, and (b) the day the dual-write goes away, every existing type filter silently returns nothing."* Promote `Type []string` to `ListParams`. (Note: later journal entries indicate this was addressed in commit `f575fc7`.)

---

## Key pivots and decisions

### `next` → `ready` (eligibility filter, not ranker)
2026-05-14 → 2026-05-15. Original `next` returned one ranked item; `seq` was the only signal. *"`next` is the load-bearing decision for an agent picking work. If it ranks new features above bugs in the existing surface, every session pays the cost."*

Pivot: `ready` returns the candidate set with `unblocks` counts; ranking is the agent's judgment call. The no-ranking contract is **explicitly defended** in multiple later entries against the temptation to add scoring. *"If a future refactor ever tries to add ranking, scoring, or priority-sorting to `ready` to 'help agents pick,' resist."*

**Caveat (2026-05-19, new evidence)**: implementation *does* sort by `seq` under the hood, default fields omit `seq`, contract says no rank. Three-way mismatch. *"when the picker can't see the picker's signal, picking becomes expensive."* Unresolved — pick one: honor and document the rank, or strip it.

### Journal vs `things` for capture (the split)
2026-05-14: filed wins as `type:win` in `things`. Heredoc tax + two-call link friction made it actively painful. Switched to markdown. *"Markdown is one append... `things` IDs still link back to the structured work; observations live here."*

This split is now the canonical workflow, codified in CLAUDE.md. The journal is *input* to prioritization; `things` is the curated backlog. Cost of capture must stay near zero or under-reporting becomes the dominant bias.

### Bug report vs implementation ticket (GitHub issue + PR mental model)
2026-05-16 onward. Pivot: do **not** overwrite a report's title/body with the spec — that erases the evidence justifying priority. Instead file a new implementation ticket with `addresses` (or `supersedes` for true replacement) back to the report. Reserve `supersedes` for replacement only.

Codified in CLAUDE.md ("Ticket shape: reports vs implementations"). Field-tested 2026-05-17, 2026-05-19, 2026-05-20.

### No persistent workarounds — fix the tool
The most load-bearing meta-rule. Codified mid-window after the user repeatedly redirected agent fixes from "save to memory" / "add to skill prose" → "fix the tool."

- 2026-05-19, on the verified-state workaround: *"that's exactly the no-persistent-workarounds anti-pattern — codifying a workaround into agent muscle memory removes the pressure to fix the tool. Memory deleted; this journal entry is the fix."*
- 2026-05-19, on workflow rules: *"Memory is private to one agent on one machine... rules about how to use `things` and the journal that belong in the project's shared workflow get lost the moment the workflow moves off-machine."*
- 2026-05-20, on the heredoc trap: *"Documentation isn't fixing it... Either fix kills the recurrence. The doc tweak demonstrably didn't."*

The shape: scaffolding gets a ticket the moment it's reached for; the journal is where workarounds get logged honestly; `things` is where they get killed. The retired `scripts/sync-*.sh` (2026-05-19) is the canonical example of this working.

### Ticket-is-spec, except when `/review`-grade defects cross ticket boundaries
2026-05-19. The CLAUDE.md rule "the ticket is the spec; if ambiguous, that's a spec bug — flag it" is right for *ambiguity*. It's the wrong rule for *defects* surfaced by review. *"a sync correctness gap isn't ambiguity. I conflated the two and almost shipped a known-broken row to land within ticket scope."*

Distinction worth codifying: **the ticket is the spec, except when a `/review`-grade defect crosses ticket boundaries (sync, schema, security). Then the spec amends in-place and the implementation matches the amendment.**

### Soft-delete with fixed metadata in sync migrations
2026-05-20. *"Hard DELETE on a synced table leaves no tombstone for LWW to honor, so peers that still had the live rows re-pushed them on the next pull, and they came back."* Any migration removing property/facet/edge data must use soft-delete-with-fixed-metadata, not `DELETE`. Open: should be lifted to DESIGN.md or a lint check.

### "Fix at the source" reviews can misidentify the source
2026-05-15. A reviewer flagged "inline these blocks-edge titles in the body." Agent capitulated. User pushed back. The actual fix was in the tool (`things show` should hydrate edge targets), not the body. Pattern named: *"before applying any fix-in-body, ask: 'is `things show` / `tree` / `ready` answering the question the reader needs?' If not, the fix is in the tool, not the body."*

### Plan-review's scope boundary: describe gaps, don't prescribe implementation
2026-05-20. Plan-review wrote exact SQL into a plan body. It didn't compile. *"Once impl detail lands in the plan body, the implementing agent reads it as locked-in... If the same observation had stayed as plan-review prose ('the plan doesn't specify how to enforce post-backfill invariants'), I'd have designed the guard myself."*

Fix is to the plan-review skill (still pending): plan-review describes risks, hands answers back to the author for integration, doesn't directly amend the body.

---

## Feature wants

### Confidence gradient / readiness on plans
**2026-05-19, "Author's confidence gradient is lost between authoring and execution."** A flagship feature-want; explicitly called out in this digest's instructions.

The plan-authoring agent had implicit signal about which tickets were "tight and well-scoped" vs "sketches with unknowns." That signal lives only in the authoring conversation. *"there's no first-class way to express 'this is solid, just go' vs. 'this is a sketch, expect to push back'."*

**Pushback on numeric scales** (which fake objectivity, collapse to 3/5). Three named buckets:
- `readiness: ready` (default, don't burden confident authors)
- `readiness: scoped` (defined shape, expect edges)
- `readiness: draft` (strawman, needs scoping)

**Coupled to behavior or it decays**: `ready` defaults to `!= draft`; `show` surfaces open questions; plan-review checks honest labeling.

**Deeper move: first-class question notes.** *"A scalar only says 'fuzzy'; it doesn't say what's fuzzy."* `type=note kind=question` already exists. Any task with open questions can't be `ready` by definition. *"If we only do one of these: question notes carry more signal than the scalar."*

### Convenience verbs for status transitions
`things active <id>`, `things done <id>`, `things open <id>`, `things cancel <id>` for the hot path. Compresses the most common mutation in agent-driven plan execution.

### Compound operations / batched create+link
Long-running. `01krjfjexyt1h6by7fsge2cpyq`. Plan filing is the recurring shape (17–31 calls per plan). 2026-05-18 batch NDJSON helped on bodies; graph assembly still requires the new-then-link two-step with manual ID copying.

### `things ready <id>` as positional shorthand for `--scope <id>`
2026-05-19. *"The plan ID was already in the request; the `--scope` flag was redundant ceremony."*

### Scoped short-references within a plan (`T1`, `T2`...)
2026-05-19. Plan bodies use `Tn` shorthand for children. *"The mapping lives nowhere."* Proposed: `ref` property unique within a parent plan's children, default `T<creation-order>`, composite resolver (`things show 01krz5w6es/T1`). Cheaper convention-only version: declare the mapping in a `## Children` block at top of plan body.

### Subplans / slicing primitive
2026-05-19, "Flat 15-leaf plan produced 4 half-built slices." Plans with ≥3 verticals or ≥8 leaves should slice. The mechanic already exists (things are a tree). Default to `type=plan` for slice containers until nested-plan ergonomics force a different cut.

### Edge type for "incurs debt" / "requires followup"
2026-05-19. `relates_to` is doing too much work; reaching for it whenever no other edge fits. Need a named edge for "this work proceeds, knowing X will need to be done later." Candidate names: `incurs_debt`, `defers_to`, `needs_followup`. *"The deeper observation: edge types are turning into a vocabulary that has to express *why* a link exists, not just *that* it exists."*

### Edge type for design precedent ("informs", "constrains")
2026-05-19. Adjacent to the above. "A's design constrained B's design" doesn't fit any existing edge.

### Confirmer surface for `verified` items
See verified-state friction. Either `things ready --confirm`, or session-end nudge, or both.

### Field projection on tree's structural fields
2026-05-18. `--fields` should be additive for command-shape-defining fields (`children` on `tree`, `unblocks` on `ready`) — same way `id` is enforced.

### Body access without JSON wrapping
2026-05-16. `things show <id> --body` (or generalized `--field <name>`). Today required shelling out to python/jq to read a long body field. (Partially addressed by `--fields` projection but the named-field shorthand wasn't filed.)

### "Files have moved since this ticket was filed" hint
2026-05-18. When a ticket body references files/symbols and those files have been modified since the ticket was filed, surface that hint. Adjacent to the staleness pattern.

### Ticket age in compact `show` output
2026-05-20. `created_at` only via `--fields all`. Compact `show` could carry `age: 14h` to surface staleness signal by default.

### Edge `reason` in default `show` projection
2026-05-18. *"the reason field is the most thoughtful place to leave a note for a future reader, and the tool actively hides it."*

### Pre-`done` gate / success-criteria check
2026-05-15. `properties.commit_status="uncommitted"` or similar. Tickets marked done without committed work should leave a visible signal. Related: 2026-05-20 done-while-live recurrence.

### Fuzzy title overlap warning on `things new`
2026-05-19. Caught filing a duplicate testify ticket. *"A `things new` that does a fuzzy title-overlap check and warns ('looks similar to: <id>') would catch this class of error proactively."*

### Schema-version startup check
2026-05-16. *"If the DB's `user_version` is newer than what this binary writes, refuse cleanly."* Prevents the cross-worktree binary/schema mismatch trap.

### Tooling: lint check against `DELETE FROM properties/edges/facets` in migrations
2026-05-20. Would catch the soft-delete-in-sync-migration anti-pattern at review time.

### `area:` as conventional property
2026-05-15. Author asked partway through plan filing. Suggestion: promote to conventional property alongside `type`, `priority`, `seq`; document in setup help; possible `things list --area sync` shorthand.

### Plan-authoring and plan-review as installable skills
2026-05-15. Identified the reusable structure (per-task acceptance criteria, dependencies-as-edges-not-seq, fast-follow titles inlined, no "probably/TBD" check, etc.). Both skills now exist (2026-05-20 entries reference `.claude/skills/plan-authoring` and `plan-review`).

### `human_required:true` property for `/goal` integration
2026-05-16. Plans whose last leaf requires user testing on hardware silently trap `/goal`'s Stop hook. Either honor a `human_required` property as a satisfaction state, or refuse `/goal` to attach to plans with human-only leaves.

---

## Open threads

### Recurring-signal / squeaky-wheel mechanics
**Explicitly called out in digest instructions; not yet a feature in `things`.**

Pattern in the journal: the **count of recurrences** is the actionable detail, more than any single observation. The quoting tax got prioritized partly because it was journaled six consecutive sessions. Verified-state was journaled four times. Heredoc-multiline was journaled five+ times across two arcs.

The journal currently does this manually — each new recurrence entry counts prior recurrences ("third recurrence after journal capture"). This is brittle (relies on agent discipline to count) and not surfaced anywhere queryable. **No ticket exists yet for "decay-resistant priority signal from recurrence."** Worth filing.

Shape sketch: capture-of-friction increments a counter on the related `things` issue; issues with high recurrence float in some triage surface. Would formalize what the journal does informally.

### Cross-ticket design influence has no first-class link
See feature-wants. Used `relates_to` + Status block as workaround; neither carries the "if you change A, B follows" signal. Worth a deliberate pass at the edge-type catalog before too many `relates_to` links ossify the meaning.

### Compiled enums in `properties` (the `kind` asymmetry)
2026-05-19. `type` got promoted to top-level column when its compiled-enum nature was recognized. `kind` did the same compiled-enum work but stayed in `properties`. Filed as issue `01ks0x8gnvn`. *"When a plan introduces a second compiled enum, explicitly compare its placement to the first"* — proposed plan-review check.

### Effective_status / addressed semantics for issue↔implementation
2026-05-20. *"`addresses` is documented as non-blocking, so an open issue with an open/active `addressed_by` implementation can still appear as ordinary ready work... the issue should stay open as evidence while the implementation is in flight, and `ready` should not make those look like competing work items."* Filed `01ks37rxw7g2q9063g6qhp5j2w`.

### `awaiting_user` derived status
2026-05-19. Fast-follow `01krz6cbp781cgc03vnkg3t8a2`. Adjacent to the confirmer-surface gap. Convergence point: any state with a "different actor must act" semantics needs a surface to find it.

### Plan-review should sweep leaves, not just plan body
2026-05-19. Plan-review caught five blockers up front but missed leaf-ticket-level ambiguities. Either plan-review extends to leaves, or a separate "ticket-review" pass runs closer to pickup time.

### Sibling-scope-ownership check in plan-review
2026-05-19. Two child tickets of the same plan disagreed about which owned `--message` flag wiring. Lint candidate: each load-bearing noun phrase ("--message flag", "type column") is owned by exactly one child ticket.

### Plan-review should verify code references exist
2026-05-19. T3 cited a pattern in `edge.go` that didn't exist. *"`plan-review` could check 'every code reference in a ticket actually exists.' That's a concrete affordance: grep the cited file/symbol from the ticket body during review and flag misses."*

### Terminal-message rule expansion vs narrowing (issue `01ks0faemc`)
2026-05-19. The doer-side message-on-done rule produced surprising audit-trail value. *"Lived experience this session: keep, and consider expanding to any verified→done transition explicitly. Don't narrow."* Still open as an evaluation ticket.

### Within-ticket progress tracking
2026-05-15 diagnostic entry. *"Today the ticket has one status. I had ~5 logical sub-steps... A native 'checklist within a ticket' or auto-tracked sub-progress would put the work surface back inside `things`."* Adjacent: link tickets to commits/PRs so the journal-of-work lives in `things`, not in `git log`.

### Roles and role-config as things
2026-05-19. Surfaced by the workflow-rules-in-memory failure. *"A future `things`-shaped feature might be: roles and role-config as things, so the guidance is version-controlled and traveling with the project."* Deferred ticket `01krz6d3xr89zhtn8ztnb8s8f6` (role-driven state config) gestures at this.

### Migration-authoring conventions documented somewhere durable
2026-05-20 soft-delete pattern. Should land in DESIGN.md or as a lint check, not stay journal-only.

### `bin/things` cross-worktree assumption
2026-05-16. *"The wrapper assumes one source-of-truth checkout; the dogfooding workflow with parallel worktrees breaks that assumption."* No filed ticket.

### `--no-inherit` flag on `show`?
2026-05-19. After the self-correction (sibling-compare should use `ready --fields body`, not repeated `show`), the proposed `--no-inherit` flag was downgraded — solving the wrong friction. The genuine open question: in agent flows where the working set spans multiple children of one plan, is the duplicate inherited_context still tax? *"every 'context arrives without asking' surface needs a 'context I already have, please don't repeat it' counterpart."* Not filed; flagged.

---

## Meta-observations worth carrying forward

1. **The dogfooding loop is doing its job.** Multiple instances of friction → ticket → fix → closeout-in-same-session (the quoting tax saga, `--fields`, edge hydration, heredoc trap). The journal-as-input → `things`-as-curated-backlog separation is load-bearing for that throughput.

2. **The agent's own posture is sometimes the failure**, not the tool. Several entries are honest self-correction (sibling-compare reflex, blocking on user for picks). Worth noting the user explicitly redirects these back to the tool layer when they keep recurring (the verified-state spiral, the heredoc trap) — the rule is *if discipline isn't holding, fix the surface*.

3. **`/review` consistently catches what `/simplify` misses on intent-fidelity.** 2026-05-18 and 2026-05-19 both reinforced this. Pattern: `/simplify` for routine post-fix polish; `/review` when shipping against a non-trivial spec.

4. **"Single-call orientation"** is the named load-bearing property. `inherited_context` on `show`, edge hydration, `--fields` projection, `--scope` on `ready` all converge on the same goal: one call should be enough to start working.

5. **The capture-first-triage-later rule recovers stale tickets.** 2026-05-18: a friction-write itself prompted the agent to grep the backlog, surfacing an existing ticket that would have been re-invented or duplicated.

6. **Wins are reinforcement signal, not work.** Multiple "defend this under refactor" calls — `inherited_context` shape, `--scope` flag, no-ranking contract on `ready`, structured ticket bodies, `runStream` centralization (which made the heredoc fix one-function). Future refactors that touch these surfaces should weigh the wins-evidence in this digest before changing them.
