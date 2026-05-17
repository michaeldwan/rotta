# Journal

Dogfooding feedback on the `things` tool itself. Append-only, chronological. This is a user interview log from a power user who knows exactly what they want.

**What belongs here:** Wins (what worked well, what to protect in refactors), friction (what was painful, what took too many steps), and feature wants (what you reached for and it wasn't there). Anything about *using the tool* that should inform what we build next.

**What doesn't belong:** General engineering observations, notes about other tools, testing methodology lessons, abstract design decisions. If it wouldn't inform a change to `things`, it doesn't belong here.

This is the *input* to prioritization, not the prioritized list. `things` is the curated backlog; this is where observations live before (and sometimes instead of) becoming `things` entries. See AGENTS.md → Dogfooding for the full workflow.

**During a session:** append entries to the end of this file as you hit friction or wins with the tool. Don't stop to decide whether it's "really" a bug. Don't dedupe. The cost of capture must stay near zero.

**End of session:** re-read this session's entries. Synthesize. Three friction entries on the same theme become one well-scoped `things` bug. A vague gripe becomes a concrete feature with an intent shape, or stays here until the shape is clear. Wins stay here as reinforcement signal. Some entries stay here forever — context, not work.

**Format:** append to the end. Each entry: `## YYYY-MM-DD — short title`, followed by **Win** / **Friction** / **Feature want** tag, the observation, and optional `Related:` line with `things` IDs.

Keep entries short and specific. The signal is in the *contrast* — what was easy that would have been hard, or vice versa — not in a generic "this was fine."

---

## 2026-05-14 — `things next` ranks additive features over critical bugs

**Friction.** Session started with `things next`, which returned `--dry-run for mutations` (a Plan 06 work unit). A manual scan of open items immediately surfaced a `priority:critical` bug (`01krjfdg4v`, silent JSON key drop) and several `priority:high` degradations of the existing surface — all clearly more important.

`next` is the load-bearing decision for an agent picking work. If it ranks new features above bugs in the existing surface, every session pays the cost of either blindly following it or doing the N+1-call override I just did. That override defeats the whole point of `next`.

Probable cause: `NextActionable` ranks by `seq` only. No weight on `properties.priority`, no weight on `properties.type=bug` vs feature, no penalty for picking a sibling when the parent already has an active child.

Related: `01krkcyr9b` (filed), `01krjfdgba` (next returns `type:plan` items as actionable — same root cause).

---

## 2026-05-14 — strict JSON decode caught a hallucinated key immediately

**Win.** Right after landing the silent-drop fix (`01krjfdg4v`), the smoke test `things new --json '{"title":"x","tags":["foo"]}'` returned a clean structured error: `{"error":"invalid JSON: unknown field \"tags\""}`.

Pre-fix the same call silently created a thing with `tags` dropped, no error. Agent would have moved on believing `tags` was stored. Post-fix the failure is immediate and names the wrong field — actionable without grepping source.

Painful alternative we just avoided: every future session would either (a) re-discover the silent drop the hard way or (b) need defensive `things show` reads after every create to verify nothing was dropped. Strict-by-default is correct for an agent-facing JSON CLI: the cost (legitimate forward-compat fields fail until added to the schema) is paid by the tool author once; the benefit (typos surface immediately) is paid back every session forever.

Related: `01krjfdg4v` (the bug this fix closed).

---

## 2026-05-14 — wins/observations belong in markdown, not in `things` (yet)

**Friction.** Started filing wins as `type:win` inside `things`. Friction surfaced immediately: heredoc-quoted JSON for every observation, then a second `link` call to attach it to the related work item. The shell-quoting bug (`01krjgbzn`) and compound-ops bug (`01krjfjex`) make `things` actively painful as a substrate for its own feedback loop — exactly when we'd most want the signal.

Switched to this file. One Read to scan, one Edit to append. `things` IDs still link back to the structured work; observations live here. Migrate when the tool grows a native journal/observation primitive or when stdin+compound-ops land.

Related: `01krjgbzn` (stdin input), `01krjfjex` (compound ops), `01krkddcww` (the win I filed inside `things` that prompted this — now canceled).

---

## 2026-05-14 — `things update` for marking bugs done was smooth

**Win.** Prefix resolution made closing bugs fast: `bin/things update 01krjfdg89 --json '{"status":"done"}'` — shortest unique prefix, one call, immediate confirmation with the full updated thing in the response. No ambiguity, no second lookup needed. This is the interaction model working as intended.

---

## 2026-05-14 — wanted to mark two bugs done in one call

**Feature want.** After fixing prime gaps, I needed to close both `01krjfdgrt` (prime gaps) and `01krjfdgng` (update semantics doc). Had to run two separate `things update` commands. Wanted: `things update 01krjfdgrt 01krjfdgng --json '{"status":"done"}'` — same mutation applied to multiple IDs in one call. This is a simpler case of the compound-ops feature (`01krjfjex`) but doesn't need the full NDJSON/edges machinery.

Related: `01krjfjex` (compound ops).

---

## 2026-05-14 — wanted `things list` to sort/rank so I could triage the backlog

**Feature want.** Session started with `things next` (useless — returned a low-leverage item) so I fell back to `things list` and manually scanned all open items to decide what to work on. What I actually wanted: `things list` sorted by priority then type, so the highest-leverage bugs float to the top without me eyeballing 15 NDJSON lines. `next` is getting redesigned to return a ranked list, but even without that, `list` having a `--sort` option (priority, created_at, updated_at) would have saved me the mental parse.

---

## 2026-05-14 — quoting gymnastics struck again filing the `next` redesign

**Friction.** Tried to file the `next` redesign thing with `--json '...'`. Body contained `>` characters and nested quotes. Had to fall back to writing a temp file and `--json "$(cat /tmp/file)"`. This is the third session in a row where the quoting tax has forced a workaround.

Related: `01krjgbznh` (stdin input).

---

## 2026-05-15 — structured ticket body let me implement without clarifying chat

**Win.** Session started with `things show 01krmcwrqy` (the `next` → `ready` redesign). The body was structured: Why / Eligibility filter / Output shape / What this replaces / Out of scope / Design notes. Read once, implemented end-to-end with zero "what does X mean" clarifying turns, zero spec-bug filings, zero guessing. The structured-body convention is load-bearing — every section did real work (Out of scope alone prevented me from over-scoping the `--scope` flag and the active-sibling penalty).

Contrast: the alternative is the agent paraphrasing the ticket back in chat and the user re-explaining — every clarifying turn is paid in tokens and risk of misalignment. The ticket-as-spec model collapses that round-trip to zero when the body is good. Defend this template under any future "simplify the ticket form" pressure.

Related: `01krmcwrqy` (first entry — ticket-as-spec win).

---

## 2026-05-15 — heredoc quoting tax, fourth-session recurrence

**Friction.** Filed two new tickets today: `01krp3atvx` (adopt testify) and `01krp3zmnq` (multi-parent semantics design). Both bodies had nested quotes, markdown tables, code blocks with shell metacharacters. Both required the `--json "$(cat <<'JSON' ... JSON)"` heredoc workaround. The single-quote `--json '...'` form fails on any apostrophe; the double-quote form fails on any `$` or backslash. There is no flag-shaped escape hatch.

This is the **fourth consecutive session** with this exact friction. Prior 2026-05-14 entry marked it the third. The recurrence count is the signal: this is not a "we'll get to it" item — it's actively shaping how I write ticket bodies. I caught myself starting to write a shorter, sparser body for `01krp3zmnq` to avoid the quoting cost, then forced myself to write the long version because the multi-parent design needs the detail. The tool's input surface is taxing the data quality of its own backlog.

Related: `01krjgbzn` (stdin input — the filed fix). Land this. Every session is paying for it.

---

## 2026-05-15 — `things` was a ticket inbox; Bash/Read/Edit/Write did the work

**Friction (diagnostic).** Honest accounting of `things` calls this session: 1× `show` (read ticket), 1× `update` (close ticket), 2× `new` (file follow-ups), 1× `ready` (smoke test of the thing I just built). Five calls. Total Bash/Read/Edit/Write calls: dozens. The actual work — writing Go, running tests, committing, pushing — never touched `things`. If the goal is for `things` to be the most critical tool in an agent's toolbox, this session is evidence we are far from it. Today `things` functioned as a single-ticket pull from an external inbox; everything between "got ticket" and "closed ticket" happened in other tools.

What `things` could plausibly own that Bash/Read/Edit/Write currently own:
- **Progress within a ticket.** Today the ticket has one status. I had ~5 logical sub-steps (db function, CLI, prime, integration test, agent docs). None were visible in `things` until I decided to file them later. A native "checklist within a ticket" or auto-tracked sub-progress would put the work surface back inside `things`.
- **Commits and PRs.** `things update ... --json '{"status":"done"}'` and `git commit` happened minutes apart with no link between them. If `things` knew which commits closed which ticket, the journal of work would live in `things`, not in `git log`.
- **The journal itself.** This file exists because filing observations as `things` is too expensive (heredoc tax, two calls per entry). Markdown won. That is a direct admission that, for this use case, `things` lost to a flat file. Either accept the split or design a native journal/observation primitive (`01krkerv4`).

Diagnostic, not a request — naming the gap so future sessions can decide which gaps are worth closing. The "if markdown is easier, we need to fix it" framing applies here directly: markdown won the journal, and `things` may be losing the within-ticket-progress surface too.

Related: `01krjgbzn` (input ergonomics), `01krjfjex` (compound operations), `01krkerv4` (native journal primitive), `01krjgmnv` (human/TUI mode — another "things should own this" surface).

---

## 2026-05-15 — `things ready` gave good orientation at session start

**Win.** Started the session with `things ready`. 14 items came back with enough context (title, body snippet, `unblocks` count) to make a prioritization call in one read. Picked structured errors (`01krjf17pz`) because it unblocks downstream work. The `unblocks` field was the tiebreaker — no other item had `unblocks:1`. One call, one decision. That's what the ready surface is for.

---

## 2026-05-15 — Structured errors uncovered a real system design question

**Win.** Implementing structured errors forced a decision: where do error types live? Starting in `internal/db/` was the path of least resistance, but user correctly called out that errors are a system-wide contract, not a DB concern. Moved to `internal/thingserr/` with type aliases in `internal/db/` for backward compatibility. The ticket didn't specify this — the conversation surfaced a better design than the spec alone would have produced. `things show` gave enough context (plan body, sibling context) for me to understand the scope without re-reading the plan file.

---

## 2026-05-15 — Test restructure was triggered by the change, not planned

**Feature want.** The test split (per-command happy/error files) was the right move, but nothing in `things` helped me realize it was needed or track it as a sub-task. The ticket said "structured errors" — the test restructure was emergent scope that I noticed mid-implementation. A "checklist within a ticket" or sub-task primitive would have let me capture "restructure tests" as a tracked sub-step the moment I noticed it, rather than just doing it and hoping I don't forget.

Related: `01krjfjex` (compound operations — the sub-task use case is adjacent).

---

## 2026-05-15 — Ticket body was a pointer, not a spec; design happened in conversation

**Friction (mild).** The structured errors ticket (`01krjf17pz`) had a three-sentence body: "Formalize the error JSON shape. Ambiguous prefix errors list candidates. Validation errors identify which field failed." The actual design — `Structured` interface, `thingserr` package, `AsStructured` with `InternalError` catchall, `EdgeNotFoundError` as a separate type, compile-time checks — emerged entirely from implementation plus two rounds of user feedback. The ticket was a direction, not a spec. That's fine for human-driven work, but an agent picking up this ticket cold would have had to make all the same design decisions with less context. If `things` eventually supports richer body structure (acceptance criteria, design notes section, open questions), tickets could carry more of the spec burden and the conversation could focus on surprises rather than basics.

---

## 2026-05-15 — Plan filing worked, but 17 calls for plan + children + links is a lot

**Win / Friction.** Filed Plan 07 (TUI v1) entirely in `things` -- no plan file needed. One plan thing with 7 children, each linked via `child_of`, one `blocks` edge, one `relates_to`. The result is good: structured, queryable, `things tree 01krpk65df` shows the full breakdown, a new session can `things show` the plan and get the body + children. But it took 17 calls: 9x `new`, 7x `link`, 1x `unlink` (to fix a mistake). The heredoc quoting tax applied to every one of those bodies. Compound-ops would collapse each create+link pair to one call, cutting 14 calls to 7. Stdin input would eliminate the quoting pain on every call. Both are already filed, but this is evidence they compound: the cost isn't per-call, it's per-session, and a planning session like this one hits it harder than a focused implementation session.

Related: `01krjgbzn` (stdin input), `01krjfjex` (compound ops).

---

## 2026-05-15 — `blocks` edge direction is unintuitive

**Friction.** Created `things link 01krpk7d18 01krpk6czm --json '{"type":"blocks"}'` intending "deps blocks scaffold" (scaffold can't start until deps is done). Got it backwards -- `source blocks target` means the source is a blocker *of* the target. Had to `grep` the test files to figure out the correct direction, then `unlink` and re-`link`. The mental model "A blocks B" reads as "A is blocked by B" just as easily as "A is a blocker of B." An error message, a dry-run preview, or even a `reason` field in the confirmation output would have caught this before I committed the wrong edge.

Related: `01krpjwh8h` (ID format -- the IDs being visually identical made the wrong-direction link even harder to spot in the confirmation output).

---

## 2026-05-15 — Plans living in `things` instead of markdown files is a workflow upgrade

**Win.** Previous sessions filed plans as markdown in `plans/`. This session filed Plan 07 entirely in `things`. The difference: the plan body is now queryable, its children are real things with status tracking, and a new session gets the full context via `things show` + `things tree` without needing to know which file to read. The plan-as-thing model that DESIGN.md describes is working -- inherited context, sibling visibility, and the tree view all contribute. The `plans/` directory is now legacy for plans 01-06; new plans should go in `things`.

---

## 2026-05-15 — `things` was the right output surface for brainstorming artifacts

**New use.** This session was a design conversation -- brainstorming the human UX, converging on a TUI plan, filing it. `things` was the output surface: the plan, its children, dependencies, and cross-references all went into the DB. Previous sessions used `things` as a ticket inbox (pull one ticket, do the work, close it). This session used it as the planning medium itself. That's closer to the stated goal of "most critical tool in the toolbox." The friction (17 calls, quoting) is worth noting, but the fact that the workflow naturally landed here -- without being forced -- is the stronger signal.

---

## 2026-05-15 — `things ready` orientation was fast and useful

**Win.** Session opened with `things ready`. 14 candidates, scanned in one read, picked the properties-filter bug because it was high priority and well-scoped. The body had enough detail ("when value is a JSON array, treat as any-of") that implementation started immediately with no clarifying questions. One call to orient, one call to read the ticket, straight to work. This is the second consecutive session where `ready` delivered good orientation — the pattern is holding.

Related: `01krmcwrqy` (ready design).

---

## 2026-05-15 — `status:done` with no audit trail caused 30 minutes of thrashing

**Friction.** Found uncommitted code in the working tree implementing title validation. The input hardening ticket (`01krjf17ta`) was `status:done`. Spent 30 minutes tracing provenance: checked `things show`, the journal, git log, plan files, grep for references. Eventually matched the ticket body ("reject control characters in titles") to the code, but there was zero record of who did the work, when, what commit it targeted, or why the status was changed. The status flip was the only signal and it was completely insufficient.

This is the strongest evidence yet that `things` needs an event/message log. A single message on the status transition — "validateTitle added, commit uncommitted, agent=claude-code_2-1-142" — would have resolved this in seconds. Without it, `status:done` is an assertion with no backing. Every done ticket is a potential mystery for the next session.

Related: `01krpjn7g1` (message log feature, filed from this session).

---

## 2026-05-15 — Stashed changes from a prior session created a provenance gap

**Friction.** The title validation code was in the working tree but not committed. The prior session implemented the feature, marked the ticket done, but didn't commit. When I started working, the uncommitted changes mixed with mine — I didn't notice until the user pointed out that prime.go had changed in ways I didn't author. Had to `git stash`, re-apply only my changes surgically, commit, then `git stash pop` and resolve conflicts to land the prior session's work separately.

The root cause is the commit policy (never commit without user approval), which is correct, but the combination of "mark ticket done" + "don't commit" creates orphaned work that the next session inherits with no context. The message log would partially fix this (the done-transition message would say "uncommitted"), but there may also be a convention gap: should a session that marks work done but can't commit leave a more visible signal? A properties.commit_status="uncommitted" or similar breadcrumb?

---

## 2026-05-15 — Design conversation naturally produced a well-scoped ticket

**Win.** The message-log feature emerged from a concrete debugging failure (the title-validation mystery), progressed through design iteration in conversation (journal primitive → message log → polymorphic attachment → mandatory messages on terminal transitions), and landed as a single `things new` with a structured body covering motivation, schema, design decisions, what it replaces, and open questions. The ticket (`01krpjn7g1`) is self-contained — a future session can pick it up without this conversation. This is the ticket-as-spec model working at its best: conversation sharpens the design, `things` captures the artifact.

Related: `01krpjn7g1` (the ticket produced).

---

## 2026-05-15 — Quoting tax, fifth-session recurrence; temp file workaround for success-criteria ticket

**Friction.** Filed the success criteria ticket (`01krpkwctp`). Body had markdown formatting, nested quotes, arrows (`->`), em-dashes. The `--json '...'` form failed. Wrote to a temp file and used `--json "$(cat /tmp/file)"`. This is the **fifth consecutive session** with this exact workaround. Prior entries: 2026-05-14 (third), 2026-05-15 earlier today (fourth, filing Plan 07). The recurrence count alone should prioritize `01krjgbzn` (stdin input). Every session is paying this tax, and it's getting worse as ticket bodies get richer — the success-criteria ticket body was ~100 lines of structured markdown. The tool's input surface is actively discouraging detailed specs.

Related: `01krjgbzn` (stdin input).

---

## 2026-05-15 — `things ready` worked but gave no signal about tickets with uncommitted prior work

**Feature want.** `things ready` listed 14 candidates. One of them (`01krjf17ta`, input hardening) was already marked done but had uncommitted code in the working tree from a prior session. `ready` correctly excluded it (status:done). But nothing in the tool surfaced "there's uncommitted work sitting here." I only discovered it because the user noticed prime.go had changed. If a ticket transitions to done but the work isn't committed, there should be a signal — either `ready` surfaces it as "done but uncommitted," or the message log (01krpjn7g1) captures the gap, or a pre-done gate (01krpkwctp) prevents the false completion in the first place. Today there's no safety net between "agent marks done" and "work actually lands."

Related: `01krpjn7g1` (message log), `01krpkwctp` (success criteria / completion semantics).

---

## 2026-05-15 — Plan 07 was readable as a ticket — but missing `blocks` edges made `ready` lie about parallelism

**Mixed signal — picking up a plan-as-thing for the first time.** Plan 07 (TUI v1) was the first plan filed entirely in `things` rather than `plans/NN-*.md`. Coming in fresh, I oriented in three calls: `list type=plan`, `tree <plan>`, `ready --scope <plan>`. The plan body inherits cleanly into every child via `things show`, so reading any single ticket gives me the full Why/Design/Non-goals/Upgrade-path. That part is genuinely working — the plan-as-thing model holds.

**The wins to defend:**
- Bodies are spec-shaped (code signatures, file paths, render layout) — pickable without chat.
- Non-goals + upgrade path in the plan body keep scope honest across sessions.
- Inherited context via `show` means I don't need to know which other tickets to read first.
- `created_by` differs between plan (`mdwan`) and children (agent IDs) — useful audit signal.

**The friction:**
1. **Missing `blocks` edges is the dominant gap.** Only one exists (Charm-deps → scaffold). `ready --scope` returned 7 of 8 children — looks like a parallel buffet, but tree/detail/tests all implicitly depend on scaffold + the db query. Without `blocks` edges, `ready` is just a seq-sorted list pretending to be a dependency analysis. The intended chain (deps → db ∥ scaffold → styles → tree ∥ detail → tests → docs) lives only in the author's head and `seq` ordering.
2. **No explicit "start here" pointer.** I inferred seq=1000 = entry. A first task could carry `priority: critical` or the full blocks-chain would surface it.
3. **`ready` doesn't show `seq`** — even though the author clearly used seq to encode order. I can't scan for "which is task 1" without opening every ticket.
4. **Plan body and child bodies duplicate** the file-layout block. If the plan shifts, children desync silently. Children should defer to inherited context, not restate it.
5. **No back-link to the JOURNAL.md entry** that motivated the plan, despite CLAUDE.md prescribing bidirectional cross-links. The "why this got prioritized" trail is lost.
6. **Uniform `priority: high` on all children** collapses to no signal. If everything is high, nothing is.
7. **Verification block exists at the plan level but not per task.** "Done" is ambiguous for child tickets — partial overlap with the success-criteria ticket (`01krpkwctp`).

**Convention proposal for future plans:** the author should encode the dependency chain in `blocks` edges, not just `seq`. If `ready` is going to be the agent's primary orientation tool, the data needs to support it. `seq` is fine as a tiebreaker for genuinely parallel work, but it shouldn't be load-bearing for ordering.

**Meta:** This is the kind of feedback that only exists because plan-as-thing was tried. The format works enough to be worth refining; if it had been broken I'd have reverted to `plans/`. Refinements > revert.

Related: `01krpk65d` (Plan 07), `01krpkwctp` (success criteria), `01krmcwrqy` (ready design).

---

## 2026-05-15 — Identity collision: two Claude Code sessions in two worktrees both stamp `claude-code_2-1-142_agent`

**Friction (with a real-world demo).** The user is running two Claude Code sessions in two worktrees of this repo simultaneously. `provenance.Actor()` resolves via $THINGS_ACTOR → $AI_AGENT → $USER, and both sessions inherit the same $AI_AGENT (`claude-code_2-1-142_agent`). Result: every `created_by` / `updated_by` field is indistinguishable between the two sessions. Worktree differs (good, distinguishable), but the actor string does not.

**Live demo of the cost:** mid-session, the user sent a prompt clearly intended for the other worktree ("`things.updated_by and things.updated_at upgraded to ms precision...`") into this session. The cross-talk was only obvious from message content, not from any tool signal. A future session reading the DB will see two streams of "actions by `claude-code_2-1-142_agent`" merged with no way to separate them.

**Possible fixes (in increasing intrusion):**
1. Append a short random/PID suffix to `created_by` at session start, e.g. `claude-code_2-1-142_agent#a3f1`.
2. Include `worktree` basename in the actor string: `claude-code_2-1-142_agent@tui-v1`.
3. Require $THINGS_ACTOR be set per worktree (manual, brittle).
4. New `session_id` property auto-stamped on every mutation, separate from actor.

Filing a triage thing so a future session picks this up. Note: `cwd` and `worktree` properties already disambiguate in the data — but agents pattern-match on `created_by` as the identity primary key, so the collision is real even with worktree info nearby.

Related: triage thing filed this session for the fix.

---

## 2026-05-15 — No fast path to capture a half-baked finding without forcing a categorization decision mid-session

**Friction.** Mid-session, I found a real bug worth a future session (actor identity collision). I tried to file it as `type:"triage"`. User correctly pushed back: `type` is the archetype (plan/task/bug/feature), not a workflow signal. Tried `triage:true` as a property. Pushed back again: think kanban. Settled on "this is probably a `status`" — but adding a `triage` status is real code (validate set, exclude from `ready`, prime, tests) and would derail the active Plan 07 work.

**The point.** Filing an incidental find should be near-zero cost. Today, there are two paths:
1. File it with whatever the right archetype is (`bug`/`feature`) at `status:"open"` — but it goes straight into the actionable queue alongside real work, polluting `ready`.
2. Write it down somewhere out-of-band (journal, scratch file) — preserves the queue, but the next session has to find it.

Neither path is "drop this in the inbox, I'll triage it later." Being in the system today implies actionability. There's no kanban "triage column" or "needs review" gate. The result: filing an incidental find forces a snap categorization decision *during* whatever work you're actually doing — which is exactly when you don't want to think about it.

**Design question (NOT to decide this session):** is the fix a new `status:"triage"` (kanban column), a separate `reviewed:bool` gate, a `needs_triage:true` flag, or something else? Each has tradeoffs. The capture friction is the signal; the right primitive isn't obvious yet.

**Meta-meta.** The act of trying to capture this derailed the session for ~10 minutes of design back-and-forth. That recursion is itself the strongest signal that the capture path needs to be one call with no decision tax. Note and move on.

Related: `01krpwtn68` (filed as `bug`, sitting in `open` — will pollute `ready` until triaged).

---

## 2026-05-15 — Without area/scope tags, a growing backlog is just a flat list

**Feature want / convention proposal.** During Plan 07 verification I filed three TUI refinement tickets (`01krpyt53p`, `01krpyt5fk`, `01krpyt5kr`). The first instinct was "these are TUI-scoped — there's no way to find that out from the title alone except by reading every ticket." The user prompted: add an `area` tag.

The fix in this session was one update per ticket: `{"properties":{"area":"tui"}}`. Then `things list --json '{"properties":{"area":"tui"}}'` returns the cluster.

**The bigger question this raises** (not for this session to answer): as the backlog grows, agents and humans need ways to slice it. Today the slicers we have are status, priority, type (archetype), and ad-hoc properties. `area` is one obvious one. So is `surface` (cli/tui/api), `subsystem` (db/parser/provenance), or `epic` (linking to a parent plan).

The question isn't whether to support tagging — properties already do. It's whether to **converge on a vocabulary** so different sessions tag consistently. If session A tags `area:"tui"` and session B tags `surface:"tui"`, the cluster fragments. Options:
1. Just write the convention down in AGENTS.md / CLAUDE.md (cheapest, fragile).
2. Add a convention list to `prime` output so every agent sees it.
3. Validate area/etc. against a known set at write time (expensive, rigid).

For now: `area:` for subsystem/surface tagging (`tui`, `cli`, `db`, `provenance`, `plan-format`). Documented here. If it sticks, promote to prime. If it drifts, file a thing.

**Meta-pattern this surfaces.** The capture-friction journal entry from earlier today asked "where does a half-baked thing live?" This entry asks "where does a categorized-but-not-actionable cluster live?" Both point at the same primitive gap: the system has no `kanban-column` / `lane` / `bucket` concept distinct from status. Tags help find a cluster; they don't tell you what to do with it.

Related: `01krpyt53p`, `01krpyt5fk`, `01krpyt5kr` (the three things this convention was applied to).

---

## 2026-05-15 — Plan-as-thing + `/goal` + manual-test gates shipped a feature in one session

**Win — the whole session arc.** First time using Claude Code's `/goal` to drive a plan-as-thing to completion. The flow:

1. Picked up Plan 07 cold via `things tree` + `things ready --scope`. Inherited context from `things show` meant zero conversation overhead reading the plan.
2. Did a metadata cleanup pass *before* starting impl: added 9 `blocks` edges, dropped uniform `priority:high` from non-critical children. This turned `ready --scope` from a 7-candidate buffet into a truthful 2-candidate critical path with `unblocks` differentiating impact. **This step was the highest-leverage move of the session** — without it `/goal` would have been picking work in random order.
3. Peeled feature commits to `tui-v1` branch (clean isolation).
4. Invoked `/goal` with a paragraph spec: loop = ready→activate→implement→check→commit→done. Stop conditions enumerated. The hook drove 6 tickets (scaffold, styles, tree panel, detail panel, tests, docs) end to end.
5. Paused at the verification gate for human TTY test. User caught 2 real bugs in 60 seconds (edges bouncing, layout jump on Plan 06) that no automated check would have caught.
6. Fixed bugs, filed 3 refinements as `triage` + `area:tui`, merged.

**What made it work:**
- The plan body was spec-shaped. Child bodies were spec-shaped. The agent didn't have to invent.
- `blocks` edges encoded real dependencies so `ready` was honest.
- The manual-test gate was non-negotiable. Visual bugs need human eyes; the agent would have shipped them.
- Filing triage `area:` tagged tickets meant scope creep stayed bounded — the urge to "while I'm here, also fix the layout" was deflected to a ticket.

**What needed iteration mid-flow** (and got captured in earlier journal entries today):
- The "what is half-baked work" question (still unresolved primitive)
- The `type` vs `triage` vs `area` taxonomy confusion (resolved into a convention this session)
- The identity collision across worktrees (filed as `area:provenance`)

**Calibration note for future plans:** the metadata cleanup before `/goal` is what made `/goal` viable. If a plan ships with only `child_of` edges and `seq` for ordering, `/goal` will work but it'll burn context exploring false-parallel candidates. **Plan authors should encode `blocks` edges, not just `seq`.** This deserves to land in CLAUDE.md / AGENTS.md when the convention is firmer.

**Session stats:** 13 commits to `main`, 1 plan + 8 children closed, 3 triage tickets filed, 6 journal entries (this is the 7th), 1 identity collision bug filed, 0 design conversations that derailed implementation. The plan-as-thing model paid for itself.

Related: `01krpk65df` (Plan 07, now done), `01krpyt53p` / `01krpyt5fk` / `01krpyt5kr` (TUI refinements), `01krpwtn68` (provenance bug).

---

## 2026-05-16 — Sync-v1 diagnostic: `things show` is a debugger; cross-worktree binary/schema mismatch bit

**Win — `things show` as a forensic tool.** Diagnosing whether the other machine's sync had overwritten data, the workflow was: pull the dangling commit from GitHub, decode the two snapshots, then `things show <id>` on this machine for each suspicious row. Comparing snapshot props against `show` output told me in 30 seconds that 6 stray `updated_by:"legacy"` properties had snuck in from the other machine's pre-sync DB. No ad-hoc SQL, no script. The fact that `show` returns clean JSON with properties as a map made it grep-and-compare friendly. Protect this shape in refactors.

**Friction — main-worktree binary can't write to a schema-002 DB.** Tried to file a ticket from `/Users/md/src/michaeldwan/agent-tasks` (on `main`) and `bin/things new` blew up with `cannot store TEXT value in INTEGER column things.created_at`. The sync-v1 branch migrated the live DB to schema 002 (INTEGER ms timestamps), but `main`'s source still writes TEXT timestamps. So every worktree on `main` is now broken against the user's real DB until sync-v1 merges.

Workaround was obvious in hindsight: `cd ../agent-tasks.sync && bin/things new …`. But the error itself didn't say "schema mismatch, switch worktrees" — it said `constraint failed: cannot store TEXT value in INTEGER column`. That's a leaky SQLite error surfacing through to the user.

Two real lessons:
1. **Schema versioning needs a runtime check at startup.** If the DB's `user_version` (or our own `meta.schema_version`) is *newer* than what this binary writes, refuse cleanly: `error: database is at schema version N, this binary only writes version N-1. Update the binary (or use the worktree where the newer source lives).` We already check this on Pull for remote schemas — the same check belongs at the local DB boundary.
2. **The `bin/things` "always runs latest source" wrapper is great until "latest" depends on which worktree you're cwd'd in.** This isn't unique to sync — any unmerged feature branch that migrates the schema creates the same trap. The wrapper assumes one source-of-truth checkout; the dogfooding workflow with parallel worktrees breaks that assumption.

**Feature want — `things sync` should chain commits, not force-push roots.** Filed as `01krsdgpvzkekhqzhmbm686cch`. Diagnostic session surfaced that the current engine pushes a parentless root commit and force-with-leases it, so every prior snapshot is one GitHub GC pass from being unrecoverable. `ca42ac3` (yesterday's snapshot from this machine) is currently a dangling object on the remote — I had to `git fetch <full-sha>` to recover it. Real history would have made this a `git log` instead of a forensic exercise. The fix is cheap (one parent flag, swap force-with-lease for fetch-and-retry on non-ff); it just wasn't in v1 because v1 optimized for "snapshot, not log."

Related: `01krsdgpvzkekhqzhmbm686cch` (chained commits ticket), `01krrsgmsvy88v7k3qgpn05gra` and `01krryvh2aw3ymyxvnd9ehr5ax` (existing sync test gap tickets — relevant because the chained-commits change reshapes the retry path they cover).

---

## 2026-05-16 — Handoff bloat is a ticket-quality signal

**Friction — caught myself writing a wall-of-text handoff prompt.** Asked to produce a prompt to pick up the chained-commits work in a fresh session, I wrote ~30 lines: ordering rationale, worktree caveat, stop-before-push gate, rationale for bundling the test tickets, pointer to a JOURNAL entry. The user (correctly) flagged this as a failure mode: *if the handoff needs that much prose, the ticket is failing to carry its weight.*

The whole point of `things` is that the ticket IS the spec. A handoff should be `things show <id>` and done. Every line of out-of-band context in a prompt is a line that won't survive context rotation, won't be discoverable from `things ready`, and won't be re-read when the work resumes after another interruption.

**What I should have done first time:** put the ordering, worktree note, stop-gate, and bundled-test-tickets directly into the ticket body — and linked the related test tickets with `relates_to` edges so the graph carries the dependency. Then the prompt is one line.

**The lesson generalizes.** If I find myself writing more than a sentence of context in a handoff prompt, that's a signal to push it into the ticket. Same for the rare exception — operational details that genuinely don't belong in the spec (e.g. \"the user's laptop is offline today\") can stay in the prompt; everything spec-shaped goes in the body.

**Protect the shape of the system:** ticket bodies that include \"Pick up these tickets in the same session\" subsections + `relates_to` edges = self-contained handoff. Prompts that recapitulate ticket contents = anti-pattern, costs tokens and rots fast.

Related: `01krsdgpvzkekhqzhmbm686cch` (the ticket I bloated around).
