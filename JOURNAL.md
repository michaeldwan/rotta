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

## 2026-05-15 — Quoting tax, sixth-session recurrence; brace-expansion permission gate (new variant)

**Friction.** Filed a sync v1 plan tree this session: parent plan, 6 task children, 1 fast-follow feature, 7 idea things, 17 edges. The quoting tax hit twice in one session — but as a new variant. The Bash permission gate flagged commands for "Brace expansion" because the `--json '{...}'` payloads contained literal `{` and `}` characters. Single-quote protection from the shell wasn't enough — the permission analyzer pattern-matches `{...}` independently of quoting context. Workaround: write each body to a temp JSON file, invoke as `bin/things new --json "$(cat /tmp/file.json)"`. Same workaround as prior sessions, different surface (permission gate this time, not shell parse failure).

This is the **sixth consecutive session** with the quoting workaround. The recurrence count has been documented for five prior sessions and the ticket exists (`01krjgbzn`). Continued capture is mostly to put the variant on record — the `{` brace-expansion check is a different failure mode than the heredoc / nested-quote issues prior sessions hit. Both go away with stdin input.

Related: `01krjgbzn` (stdin input).

---

## 2026-05-15 — Filing a multi-thing design plan: 31 calls, but the tree is the artifact

**Win + friction.** Sync v1 design landed entirely in `things` plus `docs/sync.md`. Plan tree breakdown: 1 plan + 6 task children + 1 fast-follow feature + 7 idea inbox entries + 17 edges. Roughly 31 mutating calls total. The friction is the call count — same compound-ops point as Plan 07 — but the win is that the design is now traversable: `things show 01krq0dadb6vjvja842snxzv8t` gets you the plan, `things tree` shows the children, the ideas are linked via relates_to and discoverable, the auto-sync fast-follow is filed with a blocks edge from the parent so the next chapter is visible from the current one. None of this would have been queryable if the design had only landed in `docs/sync.md`.

The combination of `docs/sync.md` (the canonical written spec, evergreen) + plan tree in `things` (the execution surface, queryable) feels right. The doc owns shape and rationale; `things` owns work tracking. They don't duplicate — the plan body explicitly says "see docs/sync.md for the design."

Related: `01krjfjex` (compound ops), `01krq0dadb6vjvja842snxzv8t` (the plan).

---

## 2026-05-15 — `area:` property emerged mid-session as a useful filing convention

**Feature want.** User asked partway through plan filing: "on all the sync-related things you create, add an area: sync tag." Caught me filing the first batch without it. Retroactively added via four update calls, then baked it into the rest of the session's creates. The convention is great — `things list --json '{"properties":{"area":"sync"}}'` will pull everything related, including ideas, future plans, the feature fast-follow, and the parent. Without it, those things would only be findable via edge traversal from the parent, which works but is harder when you don't already know the parent ID.

Worth considering: should `area` be promoted to a conventional property alongside `type`, `priority`, `seq`? Documented in the setup help text as a recommended axis for filing. Could pair with a `things list --area sync` shorthand later. Not blocking — the free-form properties + JSON filter combo is already enough — but the convention is one that other sessions are likely to want.

Related: none yet; flagging the pattern, not filing a ticket.

---

## 2026-05-15 — `type:plan` inheritance carried full context into every child via `show`

**Win.** Reviewed the sync v1 plan (`01krq0dadb6vjvja842snxzv8t`) plus its 6 children. Every `things show <child>` returned the full plan body as `inherited_context`. Never had to re-read the parent — it was already attached. For an implementing agent doing `/goal`, this means picking up a leaf task is genuinely self-contained: motivation, scope, success criteria, and canonical-doc pointer all arrive together. Load-bearing ergonomics — under future refactors, do not break inheritance.

Related: `01krq0dadb6vjvja842snxzv8t`.

---

## 2026-05-15 — Plan sequencing uses `seq` where it should use `blocks`

**Friction.** The sync v1 plan ordered its 6 children with `seq:1..6`, but `seq` is just sort order — `things ready` doesn't honor it. Schema → merge → engine → CLI is a hard dependency chain, not a preference. An agent running `/goal` would see all 6 surface as eligible and pick out of order. The fix at the plan layer is `blocks` edges between dependent siblings; the fix at the tool layer is either (a) docs/prime making clear that `seq` is presentation-only and dependencies want `blocks`, or (b) `ready` consulting `seq` as a soft ordering hint among unblocked siblings. Either way, plan authoring today doesn't make the distinction obvious.

Related: `01krq0dadb6vjvja842snxzv8t`.

---

## 2026-05-15 — `blocks` edges from a plan body have no inline titles

**Friction.** Plan body referenced "auto-sync trigger filed separately, blocks edge from this plan." The plan had 3 outgoing `blocks` edges. Reader can't tell from `show` what those edges point to — only IDs. Had to do a second query per edge to learn the titles. Either plan authors should inline fast-follow titles in the body, or `show` should resolve `blocks`/`relates_to` edge titles inline by default (similar cost to inheriting context, similar ergonomic payoff). Today the rest-of-roadmap is invisible from any single ticket.

Related: `01krq0dadb6vjvja842snxzv8t`.

Related: `01krpk65df` (Plan 07, now done), `01krpyt53p` / `01krpyt5fk` / `01krpyt5kr` (TUI refinements), `01krpwtn68` (provenance bug).

---

## 2026-05-15 — Plan-authoring and plan-review want to be skills

**Feature want.** Reviewing the sync v1 plan surfaced a reusable structure that isn't specific to this plan: per-task acceptance criteria, dependencies-as-edges-not-seq, fast-follow titles inlined, reading-list per task, "no `probably` / `TBD` / `we'll see`" check, command-surface downstream owners called out, integration-test convention honored. Two skills shippable in the plugin: `plan-authoring` (invoked at design time, forces structure) and `plan-review` (invoked before `/goal` handoff, runs the checklist). Some smaller conventions ("use `blocks` not just `seq`", "inline fast-follow titles") might land in `prime` instead. Concrete enough to be a `things` feature soon; capturing here so the synthesis pass has the shape.

Related: `01krq0dadb6vjvja842snxzv8t` (the worked example).

---

## 2026-05-15 — "Update prime on every command change" rule is over-broad

**Feedback on workflow.** AGENTS.md currently says: when a command surface changes, update `prime` output and grep the repo for stale references. This was right when the surface was small. Now it's friction — not every command is something agents reach for each session (`sync` should be automatic; `sync setup` is a one-time human action; `tui` is human-only and already excluded). `prime` should describe the *working agent surface and workflows*, not enumerate every flag. The CLI is self-describing via `--help`; duplicating it in markdown rots. Better framing: "update `prime` when agent *workflow* changes, not when commands change." Strike the grep-for-stale-references step from the universal case; keep it for renames/removals of things agents currently use.

Nested AGENTS.md per subsystem would be the natural place for command-implementation context, but Claude Code doesn't read them by default — would need symlink hacks. Deferring that part of the answer.

Related: none filed yet.

---

## 2026-05-15 — Reviewer flagged a "body gap"; the actual gap was in `things show`

**Friction.** A second-session review of the sync v1 plan said "reader can't tell what these blocks-edges are without a second query — inline the IDs and titles in the body." I accepted it and added them. User pushed back: "the whole point of this is a structured data system, why not edges? what do edges lack?"

The answer was: nothing. `things show` already returns edges, but only as plain ID lists with no titles. The friction the reviewer described was real, but the fix was at the wrong layer — it should have been in the tool (`things show` enriches edge targets to `{id, title, status}`) rather than in the body (duplicate the data). Capitulating to "fix it in the body" recreated the redundancy structured data was supposed to eliminate, and would have invited drift the next time a child was added or renamed.

Filed `01krqhc2qzf8vg6p7ch6trdr9a` (things show: hydrate edge targets) as the right fix. Reverted the body bloat.

**Pattern worth naming.** A "fix at the source" review can itself misidentify the source. The antipattern it observes might be downstream of a tool gap. Before applying any fix-in-body, ask: "is `things show` / `tree` / `ready` answering the question the reader needs?" If not, the fix is in the tool, not the body.

Related: `01krqhc2qzf8vg6p7ch6trdr9a` (things show enrichment), `01krq0dadb6vjvja842snxzv8t` (sync v1 plan, body since reverted).

---

## 2026-05-15 — `blocks` edges + `things ready --scope` together = agent-pickup-able plan

**Win.** After the first review pass added explicit `blocks` edges between children (schema → merge → engine → CLI; sync-state → CLI; all → retire), `things ready --scope 01krq0dadb` correctly returned only the two genuinely-startable tasks (schema and sync-state). Before the edges existed, `ready` would have offered all six children — an agent could pick up the engine work before schema landed and get stuck. The pair of features is load-bearing for the "agent picks up a plan and just goes" promise. Worth protecting under refactors. The cost of wiring 9 explicit `blocks` edges was small relative to the alternative (manual sequencing in prose, agent guesswork, or shipping a plan that requires a human to dispatch each step).

Related: `01krq0dadb6vjvja842snxzv8t` (the plan), `01krmcwrqy` (ready design).

---

## 2026-05-15 — `things ready` doesn't explain what's gating non-ready items

**Feature want.** `things ready --scope 01krq0dadb` returned the 2 startable items, correctly hiding the 4 that are blocked. But there's no surface for "what's gating those 4?" without inspecting each one's `incoming.blocks` edges via `things show`. For an agent that just ran `ready` and wants to predict what unlocks when, or for a human reviewing the plan's flow, that's a missing surface.

Concrete shape: `things ready --scope <id> --explain` could return ready items plus the gated items, each gated item annotated with its blocker IDs/titles. Or a separate `things blocked --scope <id>` that's the inverse view. Same data, different framing.

Connects to `01krqhc2qzf8vg6p7ch6trdr9a` (things show edge hydration) — if `show` returned edges with titles, the answer is "run show on the gated item." That's fine for ad-hoc but worse than a single `ready --explain` for predictability.

Related: `01krmcwrqy` (ready design), `01krqhc2qzf8vg6p7ch6trdr9a` (show edge hydration).

---

## 2026-05-16 — `ready` → mark active → work → mark done → `ready` was the whole loop

**Win.** Implementing sync v1 was 5 sequential tickets, and the inner loop was identical every time: `things ready --scope <plan>`, pick the only unblocked one, `things update <id> --json '{"status":"active"}'`, do the work, `things update <id> --json '{"status":"done"}'`, repeat. With `blocks` edges already wired by the plan author, `ready` always returned exactly the right next item — no scanning, no judgment call, no parent context re-read (inheritance covers that). The execution loop was effectively a state machine with `things` as the runtime. This is the load-bearing flow for agent-pickup; the underlying pieces (`ready`, `blocks`, plan inheritance, scope filter) all earn their keep here.

Related: `01krq0dadb6vjvja842snxzv8t` (sync v1 plan), `01krmcwrqy` (ready design).

---

## 2026-05-16 — Status transitions still cost a JSON-quoting tax

**Friction.** The only mutation I made on tickets across the whole session was `status: active` → `status: done`. Five tickets × two transitions = 10 calls of `things update <id> --json '{"status":"active"}'`. The JSON payload is the same five characters per call, just to flip a 4-state enum. `things active <id>` / `things done <id>` / `things open <id>` / `things cancel <id>` would compress the hot path of agent-driven plan execution. This is the same quoting-tax pattern flagged earlier (`01krjgbzn`), but specifically for the one mutation agents make most often. Worth its own surface even though general `update --json` should stay.

Related: `01krjgbzn` (quoting tax, general), `01krq0dadb6vjvja842snxzv8t` (sync v1 plan, where the 10 transitions happened).

---

## 2026-05-16 — Reading a long ticket body required shelling out to python

**Friction.** `things show <id>` returns the whole row as JSON, body included. For a long body (the sync v1 plan body, the engine-ticket body) the JSON is a wall of escaped newlines. To read it I did `things show <id> | python3 -c "import sys,json; print(json.loads(sys.stdin.read())['body'])"` — a shell-pipe + python heredoc to print one field. JSON is the right output for machine consumers, but the body field is plain markdown that humans and agents both want to read directly. Concrete shape: `things show <id> --body` prints body as-is, no JSON, no escape sequences. Generalizable as `--field <name>` for any top-level key. The cost-to-read of long bodies today gates how much detail authors put in them.

Related: `01krjgbzn` (quoting tax, adjacent surface), `01krq0dadb6vjvja842snxzv8t` (the long-body plan I had to read repeatedly).

---

## 2026-05-16 — `/goal` on a plan with a human-required leaf deadlocks the Stop hook

**Friction.** Set `/goal 01krq0dadb` (the sync v1 plan). The plan's last child requires the user to test sync on real hardware before the scripts can be retired — agent-uncompletable by design. After 5 children done and 1 leaf legitimately stuck on human action, the Stop hook kept firing with "plan not complete" feedback, and there was no way for the agent to break out short of asking the user to `/goal clear`. The hook is working as designed (condition really isn't satisfied), but the workflow has no concept of "blocked on user." Two possible shapes: (a) a `human_required:true` property the goal hook honors as a satisfaction state, or (b) `/goal` should refuse to attach to a plan whose leaves include human-only steps. Without either, plan-as-goal silently traps the agent at the last-mile cutover step that real plans almost always have.

Related: `01krq0dadb6vjvja842snxzv8t` (sync v1 plan), `01krq0kb0nbsnq9haya3kb32rj` (the human-required retire leaf).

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

---

## 2026-05-17 — `things show` was sufficient to cold-pick-up a 60+ line ticket

**Win.** Started the session with `things show 01krsdgpvzkekhqzhmbm686cch` and had everything needed to implement: goal, why, design, commit-message spec, acceptance, bundled-tests list, operational STOP gate, rollout options the code must not bake in, out-of-scope. Zero clarifying questions to the user before starting code. The contrast: without that body density, a cold pickup would have been git-blame + design-doc archaeology + interrogating the user. The lesson to defend in future refactors: rich ticket bodies are the spec, and `things show <id>` is the cheapest possible "load context" call. Anything that pressures bodies to be shorter (e.g. summarization features, body-vs-property splits) needs to weigh this against the loss.

Related: `01krsdgpvzkekhqzhmbm686cch` (the ticket).

---

## 2026-05-17 — Chained commits made `git log` on the sync remote a real audit trail

**Win.** After implementing `01krsdgpvzkekhqzhmbm686cch` and rolling out, `git log` on the remote went from "one parentless root that GitHub GC could eat at any time" to "linear history with provenance subject per commit: `from md@maco.localdomain (actor 01krqnn…) — N things, M props, K edges`." This made the LWW-bug discovery later in the session trivial to confirm: `git show <sha>` on the cleanup commit vs. the post-merge revert commit told the story without any local debugging. Concrete contrast: the yesterday-recovery saga for the `ca42ac3` dangling commit took 30+ minutes of `cat-file -p` archaeology; today the equivalent was three `git log` lines. Worth defending in future engine refactors — any change that re-introduces force-push or rewrites history loses this property.

Related: `01krsdgpvzkekhqzhmbm686cch`.

---

## 2026-05-17 — Quoting tax, seventh-session recurrence; bug-ticket bodies now hit it

**Friction.** Filed two `things new` calls today, both with multi-paragraph bodies (the LWW bug repro and the actor_id design ticket). Both required `--json "$(cat <<'JSON' ... JSON)"` heredoc construction. The bodies are richer than typical because the user asked for them to be — and the act of writing them in JSON-encoded form added real cost: I had to track escape semantics while drafting, and the bodies are visually unreadable in the tool's own JSON echo. The bug ticket I filed (LWW tiebreak) is itself prose that would have been a `things new --body-file body.md` call in one shot. Concrete shape: `--body-file PATH` (read body from file) or `--body-stdin` (heredoc directly into stdin) would collapse a 50-line heredoc into a 2-line invocation. Seventh recurrence — the quoting tax has now graduated from "annoying for trivial titles" to "actively degrading ticket-body quality for non-trivial bugs/designs."

Related: `01krjgbzn` (root quoting-tax ticket), `01krt5swc833g6708k9c1xg3k6` and `01krt5thf7fqmhxsnxjppjsgtp` (today's heredoc victims).

---

## 2026-05-17 — Mid-session ticket capture worked as designed: friction → bug + design in two `things new` calls

**New use.** While rolling out the chained-commits change, two follow-ups surfaced organically: the LWW tiebreak silently reverting our cleanup, and the "wtf is `01krqnn2mjq…`" actor-shape question. Both got captured as `things new` calls + one `things link` for the `relates_to` edge — total three calls — before the session moved on. No markdown TODOs, no in-prose deferral, no "I'll file this later." This is exactly what the dogfooding loop is supposed to produce: discoveries during implementation become curated work, immediately, with the conversation as the body source. The fact that the LWW revert was a real surprise mid-session (not a planned acceptance check) is itself the strongest evidence the loop is doing its job — without `things` as a low-friction capture surface, both observations would have ended up as journal entries at session end, then maybe-someday tickets. Worth defending: anything that raises the cost of `things new` (see the quoting-tax entry above) will erode this pattern first.

Related: `01krt5swc833g6708k9c1xg3k6` (LWW bug), `01krt5thf7fqmhxsnxjppjsgtp` (actor-shape design), `01krsdgpvzkekhqzhmbm686cch` (the parent rollout).

---

## 2026-05-17 — Quoting tax era ended: `--body` + heredoc + NDJSON shipped

**Win.** Eight sessions after the original report (`01krjgbzn`, 2026-04-22) — and four journal entries about recurrence later — the fix landed. `things new --body @file.json`, `things new <<'JSON' ... JSON`, `cmd | things new`, and `things new --body=-` are all now first-class. Bodies with apostrophes, double quotes, backslashes, and embedded newlines round-trip with zero shell-escape work. Multi-line NDJSON in / NDJSON out works for bulk creates and bulk updates; per-line failures emit `{"error","code","input"}` on the failing line and the process continues. The journal entry from earlier 2026-05-17 about ticket-body quality degrading because of heredoc friction was the immediate motivator — bug-ticket bodies should be cheap to write, and now they are. Future-defense shape: any refactor that re-introduces a single canonical "all input goes through one string-shaped flag" needs to weigh this against the 8-session cost of the previous regime.

Related: `01krjgbzn` (root report), `01krvh04vt` (the implementation ticket), `01krvgrnfw` (the parent plan).

---

## 2026-05-17 — `plans/*.md` is parallel infrastructure to `things` — dogfooding gap

**Friction.** During the doc sweep I needed to grep `plans/02–06.md` for stale `--json` references on mutation commands. The user immediately flagged it: "why are there plan files? previous session? just a surprising fail since the point of things is to replace plan files." Real observation. Six markdown plan documents (`plans/02-crud-cli.md` through `plans/06-agent-integration.md`) sit in the repo alongside `things`-managed plans like `01krvgrnfw` (the I/O-protocol plan I just implemented from). They're historical predecessors — written before `type:"plan"` existed — and have been kept-in-sync-ish via prose edits. This session I had to edit five of them to drop stale `--json` examples, which is exactly the maintenance burden `things`-managed plans were supposed to eliminate (plan body is single source of truth; descendants inherit it via `child_of`). They should be either migrated into `things` as `type:plan` rows with the markdown deleted, or deleted outright if they're frozen historical context. Either way: continued existence is a smell, and every session that has to sweep them is paying for the dogfooding gap.

Related: (no ticket yet — should be filed; called out as a follow-up.)

---

## 2026-05-17 — Bug-report + implementation-ticket pattern, field-tested

**New use.** The AGENTS.md update from 2026-05-16 ("Ticket shape: reports vs implementations") got its first real workout. The original quoting-tax report `01krjgbzn` (Apr 22, six recurrence entries by then) stayed in place as the audit trail; the implementation ticket `01krvh04vt` was filed off the I/O-protocol plan with a `supersedes` edge back to the report and a `child_of` to the plan. The implementation ticket's body became the spec — converged design from the plan, error rules, reading list, done-when criteria — and the report's body kept its observation history. A future reader can follow the edges to see *what was hit (8 sessions of it), what was proposed, what shipped, and how the design evolved*, without any of those facts being lost or overwritten. Concrete contrast with the prior shape: the alternative was to edit the report's title and body into the spec, which would have erased the recurrence-evidence that justified prioritizing the work in the first place. `supersedes` made it possible to preserve both cheaply. This pattern should be the default for anything that grows observation → design → work.

Related: `01krjgbzn`, `01krvh04vt`, `01krvgrnfw` (the plan), AGENTS.md "Ticket shape" section.

---

## 2026-05-17 — `things ready` output unscannable; reached for jq instead of the tool

**Friction.** User asked "what's next." Ran `things ready`, got 90KB persisted to a file because every row is the full thing (body, timestamps, properties, edges). Needed only `id`, `title`, `priority`, `unblocks` to summarize candidates. First attempt was a `head | while read | python3 -c json.loads` one-liner, which then failed because bodies contain literal control characters (legal per spec — `Bodies are unrestricted`) and python's default decoder rejects them. Fell back to `jq -rc` which tolerates them.

Two signals here:

1. `ready` specifically is the "what should I work on" surface. Returning the full body in every row is the wrong default — id+title+priority+unblocks would cover essentially every use of the command. The ticket for `--fields` projection (`01krvgv4z2mg`, high) is already filed and would fix this exactly; I just didn't remember it existed and reinvented the workaround in shell. That's signal that the ticket is real friction, not just an idea.
2. NDJSON consumers in the shell ecosystem are not uniformly control-char-tolerant. Bodies-unrestricted is the right call (don't penalize content for tooling fragility), but it means agents should reach for `jq` not `python -c`. Not a tool bug, just an observation worth keeping.

Contrast: with `--fields` landed, this whole exchange is `things ready --fields id,title,properties.priority,unblocks` and the output is directly readable in the response. No file persistence, no jq, no failed python detour, and I wouldn't need to remember which JSON parsers handle control chars.

Related: `01krvgv4z2mg` (the fix), `01krvgrnfw` (input/output surface redesign — same theme).

---

## 2026-05-18 — closeout: --fields shipped in the same session the friction was logged

**Win.** The unscannable-`ready` friction logged earlier today became `01krvgv4z2mg` shipped in commit `4b9b26e` — same session, journal entry → ticket lookup → implementation → done in roughly an hour. Two patterns worth protecting:

1. **Journal entry surfaced a ticket I'd forgotten existed.** The friction-write itself was the prompt to grep the backlog ("is this already filed?"), and the answer was yes. Without the journal step I would have either reinvented the workaround again or filed a duplicate ticket. The capture-first-triage-later rule does the work even within a single session.
2. **The friction's "contrast" line — `things ready --fields id,title,properties.priority,unblocks` would be one call** — became the acceptance test. After shipping, running that exact command and seeing the predicted output is the closeout: friction → ticket → fix → verified-against-the-original-prediction. The contrast line was already the eval.

Also worth noting: `/simplify` caught three real issues post-implementation (precomputed rank map, baseDefaults dedupe, `MustParseDefaults`-that-can't-panic). Not journal-worthy for `things` itself — those are about review tooling — but reinforces that the dogfooding loop pairs well with code review as separate phases.

**Triage practice this entry establishes:** when a friction → ticket → fix loop closes, append a closeout win entry rather than editing the original friction. The original stays as the audit trail; the closeout adds the "and here's what shipped" marker for chronological readers and reinforces what works in the loop. Do not edit old entries.

Related: `01krvgv4z2mg`, commit `4b9b26e`, [previous entry] above.

---

## 2026-05-18 — `inherited_context` on `show` is doing real work

**Win.** Picked up `01krvgv5ss64np` (filter polymorphism phase 2) and ran `things show <id>` to read the spec. The response carried `inherited_context` with the full Phase 1 plan body inlined. I never had to call `show` a second time on the parent plan to understand what Phase 1 had shipped, what was deliberately deferred, or what "consume `internal/input`" was pointing at. One call instead of two, and — more important — I didn't have to *know* there was a parent worth fetching. The hierarchy is doing the discovery work, not me.

Contrast: if `show` returned only this ticket's body, I'd have read it, hit "depends on the wire-format ticket landing first," paused to look up that ticket, and the design context would arrive as a second-class artifact ("oh right, there's a plan above this"). With `inherited_context`, the plan's framing — what's in scope, what's deferred, what's a sibling track — is the first thing I read alongside the ticket itself. That's the difference between starting work with the picture and reverse-engineering it from breadcrumbs.

Worth protecting: any refactor of `show`'s response shape should keep `inherited_context` as a top-level field that's hard to miss, not bury it under `edges.parent.body` or require an explicit flag.

---

## 2026-05-18 — ticket-as-spec caught a scope hole; tool tolerated the pushback cleanly

**Win.** The phase-2 ticket said "apply `--filter` source polymorphism to `list`, `tree`, `ready`" and described itself as "input plumbing, no new unit work." Reading it before coding, I realized `tree` and `ready` don't accept filters today *at all* — adding `--filter` to them means designing new semantics (does a tree-filter prune branches? does ready's filter intersect with eligibility?), which is the opposite of "just plumbing." Pushed back, scoped the PR to `list` only, filed `01krwqj2fedk8z` for the tree/ready design work, and added a `## Status (2026-05-18)` block to the original ticket explaining the split.

Two things worked here:

1. **Ticket-as-spec discipline holds.** "If anything's ambiguous, that's a spec bug — flag it" (AGENTS.md) is the rule, and the cost of following it was low: one paragraph in the response, one new ticket via heredoc + two `link` calls, one body update on the original. Total overhead ~3 minutes. Compare to silently building the wrong thing for 30 minutes and having to back it out.
2. **The data shapes already had the right primitives.** `supersedes`/`child_of`/`relates_to` edges + status-block-on-original gave me everything I needed to record "the report's still valid, the implementation got split, here's the new ticket." The bug-report-vs-implementation pattern (see memory) is a real workflow, not just guidance — it has the edge types behind it.

Friction footnote: filing the follow-up was `new` + `link child_of` + `link relates_to` = three calls. Compound-ops is already on the backlog (`01krjfjexyt1h6by7fsge2cpyq`). Another data point that this is the common shape, not a rare one.

Related: `01krvgv5ss64np` (closed), `01krwqj2fedk8z` (new), `01krjfjexyt1h6by7fsge2cpyq` (compound ops, recurring friction).

---

## 2026-05-18 — "Decision needed:" block in ticket body eliminated a design pass

**Win.** User asked "anything left to design?" before I started the sync-provenance fix. The ticket body (`01krrsgeztpegcrvak67p364gs`) had an explicit `Decision needed: pick the actor source. Likely (b): read at write time via provenance.Actor(...). Alternatives: (a) thread actorID..., (c) leave <emptystring> as local-origin sentinel...` paragraph. Answer to the user was one sentence: "Nothing left — option (b) is correct, (a) threads through every callsite for no upside, (c) defers the problem." Total design pass cost ~30 seconds.

Contrast: without that block, "anything left to design?" requires (1) re-reading the full body, (2) inferring whether there are open questions, (3) generating the alternatives ourselves, (4) picking among them. Easily 5–10 minutes and prone to missing constraints the original author already considered. The `Decision needed:` shape is a load-bearing convention — ticket authors writing it down at report-time pays off massively at implementation-time, even for the same agent on a different day.

Worth defending: nothing enforces this shape, it's just a prose convention. It would be cheap to teach `plan-authoring`/`plan-review` to flag tickets that propose non-trivial work without an explicit decision block, or to add a `properties.open_questions` shape. Current cost of the convention is "author remembers to write it"; cost of using it is near zero.

Related: `01krrsgeztpegcrvak67p364gs` (the report this entry is about).

---

## 2026-05-18 — Hydrated edges on the close response surfaced a follow-up I'd have lost

**Win.** First post-ship use of edge hydration (`01krqhc2qzf8vg6p7ch6trdr9a`, landed in commit `15ab5e0` mid-session). Closed the bug via `things update 01krrsgeztpegcrvak67p364gs --body '{"status":"done"}'`. The response included `edges.incoming.relates_to: [{"id":"01krrsgmsvy88v7k3qgpn05gra","title":"Sync test coverage gaps: same-ms LWW collision...","status":"open"}]` — i.e. the related ticket *and its title and status*, inline. Didn't have to remember the relates_to existed, didn't have to call `show` on the related ID, didn't have to look up its status. The follow-up this fix unblocks (same-ms LWW collision testing) was right there in the close response.

Contrast: pre-hydration, the same close call would have returned `relates_to: ["01krrsgmsvy88v7k3qgpn05gra"]` — opaque ID. I'd have either ignored it (just an ID, who knows what's there) or made a follow-up `show` call to find out. Hydration changes the default behavior from "agent has to be curious" to "the next-step thread is in the response." Same shape that makes `inherited_context` work — the connective tissue arrives without being asked for.

Same-day verification of a shipped feature against a real workflow: ticket-close → see the follow-up → the follow-up is exactly the test-coverage gap the bug body warned about. Loop closed in one response.

Related: `01krqhc2qzf8vg6p7ch6trdr9a` (the feature), commit `15ab5e0`, `01krrsgmsvy88v7k3qgpn05gra` (the surfaced follow-up).

---

## 2026-05-18 — closeout: edge hydration ticket validated by the very command it fixed

**Win.** Shipped `01krqhc2qzf8vg6p7ch6trdr9a` (hydrate edge targets with title + status) in commit `15ab5e0`. The acceptance test was `things show 01krqhc2qzf8vg6p7ch6trdr9a --fields edges` — running the new feature against its own ticket — and the response inlined the parent plan's `{id,title,status}` in the `relates_to` edge. Self-referential closeout: the ticket exists *because* this exact query used to require N follow-up calls; now one call answers it, and the answer is "here's the sync v1 plan I'm related to" with full orientation in 90 bytes.

The two-call-to-one-call savings stack with the `inherited_context` win from earlier today and the `--fields` compactness win from yesterday. Three independent recent ships converging on the same property: *one `show` call should be enough to start working on a ticket.* Worth naming the property explicitly: "single-call orientation" is a load-bearing design goal, and refactors that fragment a thing's context across multiple calls regress it.

Process note: the closeout pattern from this morning's `--fields` entry (append a `closeout` win rather than edit the original friction) applied cleanly again. The original report at `01krqhc2qzf8vg6p7ch6trdr9a` stays as the audit trail; this entry marks "shipped and verified."

Related: `01krqhc2qzf8vg6p7ch6trdr9a` (the ticket), commit `15ab5e0`, [2026-05-18 inherited_context entry], [2026-05-18 --fields closeout entry].

---

## 2026-05-18 — Status mutation still costs the JSON tax; second recurrence post-`--body` rename

**Friction.** Closing the edge-hydration ticket was `things update 01krqhc2qzf8vg6p7ch6trdr9a --body '{"status":"done"}'`. The `--json` → `--body` rename didn't change the calculus — status flips are still 5 characters of payload wrapped in JSON-shell-escape ceremony. Second recurrence in the journal (first was 2026-05-16, "Status transitions still cost a JSON-quoting tax"). The agent-driven plan-execution loop (`ready` → `update --body '{"status":"active"}'` → work → `update --body '{"status":"done"}'`) hits this on every leaf, and the cost is paid even when the body literally encodes a 4-state enum.

The shape that would fix it is unchanged: convenience verbs (`things active <id>`, `things done <id>`, `things open <id>`, `things cancel <id>`) for the hot path while `update --body` stays for everything else. Recurrence is the actionable detail — the friction survives the input-overhaul that fixed the body-quoting tax because status mutation isn't a body problem, it's a "this should be one positional argument" problem.

Related: [2026-05-16 status quoting entry], `01krjgbzn` (root quoting-tax, body side fixed), `01krjfjexyt1h6by7fsge2cpyq` (compound ops, adjacent).

---

## 2026-05-18 — `--filter` + `--fields` made backlog re-slicing a conversational primitive

**Win.** User asked "what's next" → ran `things ready` and surfaced 7 high-priority items. User then asked "any smaller bugs" → one call: `things list --filter '{"properties":{"type":["bug"]}}' --fields id,title,properties.priority,properties.area`. Got exactly the bug subset, exactly the columns needed to compare scope, and could recommend three candidates in the next response. No jq, no `head | grep`, no second-pass `show` to figure out priorities. Triage felt like SQL against the backlog rather than text-wrangling NDJSON dumps.

This is the second corroborating hit for the `--fields` win logged this morning, but on a different access pattern: the ready-output entry was about *one* high-volume listing made readable; this is about *re-querying mid-conversation* as the user shifts the question. Both surfaces — the eligibility queue and the typed-property filter — now compose to support "show me X, no actually show me Y" without paying a full-body output tax on each turn. Worth defending in any future refactor that touches the list output shape: the cheapness comes from the *combination* of filter and fields, not from either alone.

Related: `01krvgv4z2mg` (--fields), `4a21104` / `cbcac4d` (filter rename + --fields shipping commits).

---

## 2026-05-18 — bug ticket scope was the symptom; /simplify found the bug class

**New use.** Picked up `01krvh3n…` ("tree shows stale children after unlink") and wrote red tests for two queries — `GetChildren` and `ListRootThings` — both missing `AND deleted_at IS NULL`. Fixed, green, shipped. Then `/simplify` with go skills loaded launched three review subagents in parallel; the code-reuse agent immediately grepped `FROM edges`/`JOIN edges` across the whole `internal/db/` tree and surfaced **9 more call sites with the same bug** in `wouldCycle`, `assignSeqIfAbsent`, all 5 CTEs in `ready.go`, and `WalkPlanAncestors` + `GetSiblings` in `inherit.go`. Two-character fix per site, all real bugs (unlinked blockers still gating readiness, unlinked plan parents still inheriting context, etc.).

The interesting thing for `things`: the original ticket's title and proposed scope was tree-only, and I dutifully closed it after fixing the two queries the symptom pointed at. The bug *class* — "every edge query that doesn't filter `deleted_at IS NULL` is broken the same way" — was outside the ticket's framing. Review caught it; the ticket structure didn't prompt me to ask "where else?" before declaring done.

Not sure there's a clean ticket-shape fix here. A `## Audit checklist` convention on bug reports would help ("when fixing, also check: X, Y, Z") but that puts the burden on the original reporter to predict the blast radius, which is exactly what they often can't do — that's why the bug was filed in the first place. More promising: this is an argument for **routine post-implementation `/simplify` runs** as part of the close-the-bug ritual, not as an optional polish step. The cost was three subagents in parallel and ~30s of my time; the catch was 9 latent bugs. Pattern worth adopting: **bug fix → tests green → simplify before marking done**, especially when the fix is a one-line SQL/predicate change that has the shape of "this might exist elsewhere."

Related: `01krvh3n41n83dzj0yww1209ch` (closed), `01krxpxxcah5dph1s49n6t5wa2` (index follow-up filed from review).

---

## 2026-05-18 — Ticket asked for tests that mostly already existed; reading first saved the day

**New use.** Picked up `01krrsgmsvy88v7k3qgpn05gra` ("Sync test coverage gaps: same-ms LWW, push-rejected retry, merge stats"). Body proposed three new txtar scripts. Before writing any of them I read `internal/db/merge_test.go` and `internal/sync/git/engine_test.go` — and the existing coverage was substantial: `TestMergeTieActorBreak` already had same-ms for things, `TestMergeStatsCoverAllOutcomes` partly covered stats, `TestEnginePushRejectsNonFastForward` exercised the engine-layer retry. The actual gap was narrower: properties + edges variants of the tiebreak, a comprehensive 3-table × 4-outcome stats test, and the CLI-wrapper retry path (which needs a pause-between-pull-and-push test hook). Scoped to Go unit tests, filed a follow-up for the test-hook work, status-blocked the original, shipped in ~111 lines.

Failure mode this avoided: writing three new txtar scripts as proposed, duplicating ~60% of what `merge_test.go` already had, and missing that the engine layer already covered the third item. The ticket author (a prior me) couldn't realistically have known the current coverage state when filing — the tests landed across multiple sessions after the report. **Tickets that say "tests are missing" age fast** in a way that "feature X is missing" doesn't. Worth recording the workflow lesson: when a ticket proposes new tests, the first read isn't the ticket body, it's the existing test file. Reverse for feature/bug tickets where the ticket body is canonical.

Not a tool-shape ask exactly, but it does point to a `show`-time enhancement worth considering: when a ticket body references files (`tests/testdata/sync.txtar`, `cmd/things/sync.go:184`), surface a "files have been modified N times since the ticket was filed" hint. That's the signal that "the world has moved, re-read before believing the body." Currently I have to remember to grep. (Filing-as-a-ticket would be premature — the pattern needs more recurrence first. Journaling for now.)

Related: `01krrsgmsvy88v7k3qgpn05gra` (closed), `01krxs9g7qkag3051r7mm2x80d` (push-rejected follow-up), commit `29092d4`.

---

## 2026-05-18 — Heredoc bound to a compound `&&` chain tripped "pick one source"

**Friction.** Tried to file the follow-up ticket and update the original in one shell line:

    things link <new> <orig> --body '{"type":"supersedes"}' && things update <orig> <<'JSON'
    {...}
    JSON

The error fired on the *first* command: `payload flag has a literal value and stdin is piped: pick one source`. In zsh (and bash) the heredoc binds to the entire compound command, not just the last invocation — so `things link ... --body '{...}'` got the heredoc as stdin and correctly flagged the conflict. The error message is accurate; the surprise is that the FIRST command's complaint references stdin I never thought I was feeding it. Split into two invocations, both worked.

This is a small instance of the long-running compound-ops theme (`01krjfjexyt1h6by7fsge2cpyq`). The friction isn't really about "pick one source" being wrong — that check is good — it's that any agent reaching for shell `&&` to chain mutations hits this edge case any time one of the mutations uses a heredoc and any other in the chain uses `--body`. The shell-side fix is `{ ... } < /dev/null && ...` to scope stdin, which nobody is going to remember. The tool-side fix is the same as it's been: one invocation, one transaction, multiple ops in the payload.

Related: `01krjfjexyt1h6by7fsge2cpyq` (compound ops, Nth recurrence — adding this entry not because compound-ops needs another data point but because the *shape* of how this friction surfaces is new: not "too many calls" but "the calls don't compose under shell"`).

---

## 2026-05-18 — Dogfooding the fix: `updated_by` visible on link output immediately confirmed the change

**Win.** After landing the `updated_by` fix (`01krxy8dm`), filed a followup ticket with `things new` and linked it with `things link ... --body '{"type":"relates_to"}'`. The link response immediately showed `"updated_by":"mdwan"` and `"updated_at":"..."` — the new fields were visible on the very operation that created them. This was a two-call workflow (new + link) and both outputs confirmed the fix was live without needing a separate `show`. The ticket that motivated this work was itself discovered via `things show --fields all` exposing the gap by contrast — `--fields all` returned everything *except* `updated_by`, which is exactly how a "claims to return everything" feature should surface omissions.

---

## 2026-05-18 — Bulk NDJSON turned plan filing from call-sprawl into batch work

**Win.** Filed the event-log implementation plan as 1 parent, 7 child tasks, 1 fast-follow, 2 ideas, and 26 edges. Pre-`--body`/NDJSON this would have been ~37 separate mutation calls plus shell-quoting pain. Today it was three real batches: parent `new`, bulk child/follow-up `new`, bulk `link`, then a few `update` batches to address plan-review findings. The bodies were still rich markdown, but heredoc NDJSON made them writable in the command itself and positional-aligned output made it easy to capture IDs for linking.

The remaining friction is not body input anymore; it's graph assembly. I still had to manually copy IDs from `new` output into the bulk `link` payload. Compound create+link would be the next big compression for plan authoring, but the I/O overhaul changed the experience from "too painful to do often" to "batchable and tolerable." Protect bulk NDJSON under future mutation refactors.

Related: `01kryfkjq5dr8zk413eft2vfka` (event-log plan), `01krjfjexyt1h6by7fsge2cpyq` (compound ops).

---

## 2026-05-18 — `--body @file.json` treats pretty-printed single objects as NDJSON

**Friction.** Wrote a long plan body to `/tmp/plan-parent.json` as a standard pretty-printed JSON object (multi-line, indented). Ran `things new --body @/tmp/plan-parent.json`. Got ~10 per-line errors: `invalid JSON: unexpected EOF` for the opening `{`, `cannot unmarshal string into Go value of type db.CreateParams` for each property line, and so on. The parser treated every line of the file as a separate NDJSON object.

The mental model collision: for a human/agent, "write the body to a file, point `--body` at it" is the natural way to handle long content. For the tool, `--body @file` means "this file is an NDJSON stream" — which is correct for bulk operations but unexpected when the file is one object. Worked around with `jq -c . file.json > file.ndjson`. Now I know; next agent won't.

The ergonomic fix would be: detect whether the file's first line is a complete JSON value. If yes and there's only one top-level value in the file, treat as singular. Else NDJSON. Or simpler: accept pretty-printed JSON-array `[{...}]` form as bulk, and treat any single-object file as singular regardless of formatting.

---

## 2026-05-18 — `things tree --fields` strips children by default

**Friction.** Verified my freshly-filed plan with `things tree <id> --depth 2 --fields id,title,properties.type,properties.priority`. Got back the parent thing only — no `children` array. Re-ran without `--fields` and the children appeared. Re-read `prime` to confirm: `--fields` is a strict replacement of the default projection, and for `tree`, the default includes `children` while my explicit list didn't.

This is technically documented behavior, but for `tree` specifically it's surprising — the entire purpose of the command is hierarchy. Stripping children via projection turns `tree` into a slightly fancier `show`. The fix shape: either `children` should be implicit on `tree` regardless of `--fields`, or `--fields` should compose additively for tree's structural fields. The latter is more general; the former is friendlier.

Lost about a minute of "wait, did the child_of edges not actually land?" debugging before re-reading the docs. Cheap, but cheap-and-stupid friction is worth fixing because it teaches new agents to distrust their own tool.

---

## 2026-05-18 — Plan body inheritance held up under 15-child load

**Win.** Reinforces `2026-05-18 — inherited_context on show is doing real work`, but at a new scale. Filed a 15-child plan; each ticket body is ~30 lines because it can lean on the 100+ line plan body that will be `inherited_context` when an implementing agent runs `things show <ticket-id>`. Without inheritance, every ticket would need ~5× the prose to re-establish vocabulary (`type` enum, `kind` semantics, `addresses` direction, `effective_status` derivation rules). That cost would either bloat tickets into unreadable walls of duplicated context, or push the design into a separate `docs/` markdown file that the plan and tickets all point at — the same `plans/*.md` dogfooding gap journaled on 2026-05-17.

The load-bearing property: tickets read top-down. An agent picks up T7 via `things ready`, sees the ticket's motivation in ~3 lines, then sees the full plan context as `inherited_context` without asking. The cost of capture for the *plan author* is one body; the value of capture for the *implementer* is N bodies. Protect this under refactors. Specifically: any future change to `show`/`tree` that defaults to *not* hydrating inherited_context would silently destroy this ergonomic.

---

## 2026-05-18 — Edge `reason` field is write-only from `things show`

**Feature want.** Linked the new spine plan to the old event-log plan with `things link <new> <old> --body '{"type":"supersedes","reason":"Reshaped scope: notes-as-things, separate changes table, ..."}'`. The reason captured *why* the supersession happened — exactly the kind of context a future reader would want when they land on the old plan and wonder what happened to it.

But `things show <old-plan>` doesn't surface the reason. The edges output shows `{"id":"...","title":"...","status":"...","updated_at":"...","updated_by":"..."}` per linked thing — no `reason`. To see why I superseded the old plan, a future agent would have to know that edges have a `reason` field, then query it separately. Almost nobody will know.

Intent shape: "show me the relationship's own metadata, not just the linked thing." Could be a `--fields all` thing (probably already includes it; should verify). Could be that show's default edge projection should always include reason when non-empty. Could be a `things edges <id>` command for "tell me about the edges, not the things." Any of these would surface the context I just spent effort capturing.

Currently the reason field is the most thoughtful place to leave a note for a future reader, and the tool actively hides it. That's the inversion worth fixing.

---

## 2026-05-19 — Sync cutover: `scripts/sync-*.sh` retired

**Win.** `things sync` has been running on both machines against the private `things-sync` repo for long enough that the shell scaffolding earned retirement. Deleted `scripts/sync-push.sh`, `scripts/sync-pull.sh`, and the matching `mise.toml` tasks. `scripts/` is now empty (and gone). The only grep hit left for `sync-push|sync-pull` outside `.git/` was a temp-dir name in `internal/sync/git/engine.go` — unrelated, kept.

The scaffolding-with-a-ticket rule worked exactly as designed: the scripts shipped as temporary unblockers, `01krq0kb0n` was filed the moment we leaned on them, and they died on schedule once `things sync` was load-bearing. No prose, no skill, no convention codified the workaround — it stayed in shell where it could be deleted in one commit. The cutover itself was four file changes and a journal entry. This is the shape "no persistent workarounds" is supposed to take.

Related: `01krq0kb0n` (this ticket), `01krq0dadb6vjvja842snxzv8t` (sync v1 plan).

---

## 2026-05-18 — Picked T1 from a 15-child plan and shipped without asking a question

**Win.** User said "let's work on 01krz5w6es" (the spine v1 plan). Two calls — `things show <plan>` to read the body, `things ready --scope <plan>` to pick the next leaf — and I was on T1 with full context and zero ambiguity. The plan body itself did almost all the work: a "Decisions resolved post-review" section explicitly listed the five questions that would have come up mid-implementation (where does `type` go on the create payload? does auto-record cover `create`? what's the backfill heuristic?) and answered them. The ticket body for T1 then layered its own reading list, deliverables, done-when, and verification — I implemented migration + Go API + tests + ran the suite green without a single clarification round-trip.

What's worth protecting: the *combination* of `--scope` on `ready` and the plan-authoring convention of resolving review blockers in the plan body. `--scope` makes "what's the next thing to do" a one-call query that's bounded to the right context; the locked-decisions-in-body pattern makes "do I have what I need to start" a binary yes/no on read. Pre-`--scope`, scoping required either prefix matching or pulling the whole `ready` list and filtering by eye. Pre-locked-decisions, every meaty plan body had a 30-minute Q&A phase before any code could be written.

Two reinforcement signals from this session worth defending: (1) `ready --scope` returned 4 parallel-eligible tickets with `unblocks` counts, which is the right shape — picking is a judgment call, not a ranking; (2) the show/ready/show-leaf rhythm is now muscle memory, and that's a function of compact default output, not a workflow doc anyone read.

Related: `01krz5w6es` (plan), `01krz69bjj` (T1, landed as commit `7c316a5`).

---

## 2026-05-18 — `tree --fields` silently dropped the `children` key

**Friction.** First call of the session was `things tree 01krz5w6es --fields id,title,status,properties.seq,properties.priority --depth 1`. Output was the root node with no `children` field — looked like the plan had no children, which would have been wrong (it has 15). I almost journaled it as a tree-direction-handling bug before checking with no `--fields`: works fine, `children` is there.

The mechanic: `--fields` replaces the default selection wholesale, and `children` is in the default. So if you project columns on `tree`, you have to remember to include `children` explicitly or you get… a one-node tree. That's a footgun in exactly the same shape as the "list output should always include id" rule the CLI already enforces — `tree` without `children` is just `show` of one node, and asking the user to opt in to the *defining* field of the output is the wrong cut.

Two possible fixes worth flagging:
1. **Make `children` an always-on field for `tree`** (and `unblocks` for `ready`?), the way the row identifier already is. `--fields` then projects within each node, not over the recursive structure.
2. **`--fields` is additive for command-shape-defining fields.** A whitelist per command of "things you can't accidentally drop."

The first cut is cleaner and matches the existing model for `id`. Not filing as a ticket yet — want to see if this hits again with `unblocks` on `ready` before generalizing the rule. Logging the data point.

Related: `01krvgv4z2mg` (the original `--fields` shipping work, which is excellent in every other respect).

---

## 2026-05-18 — Ticket cited a code pattern that didn't exist

**Friction.** T3 of the spine plan (`01krz69bjkevw65kxm72wvmbj2`) told me to "mirror exactly the existing `blocks`/`blocked_by` direction handling in `edge.go`" when adding `addresses`/`addressed_by`. Read `edge.go` end-to-end looking for the pattern — it isn't there. Today, *all* incoming edges surface under their type name (`incoming.blocks`, `incoming.child_of`, `incoming.relates_to`); there is no inverse-naming machinery anywhere. The plan body's success criterion 8 is unambiguous about wanting `addressed_by` on the issue side, so the intent was clear, but I had to choose: (a) introduce inverse-naming for `addresses` only (asymmetric), or (b) extend it to `blocks→blocked_by` too (consumer-visible breaking change beyond ticket scope). Picked (a) and flagged it.

What this is really about: plan authors writing tickets reach for "mirror the existing X pattern" as a shortcut to avoid re-specifying surface details. When the cited pattern is real, that's a great compression. When the cited pattern is *aspirational* (the author was thinking of how it *should* work, not how it does), the implementing agent eats a 5-minute spelunk and then a judgment call the ticket didn't expect them to make. Hard to prevent at the tool level — this is a plan-authoring discipline issue — but worth noting that `plan-review` could check "every code reference in a ticket actually exists." That's a concrete affordance: grep the cited file/symbol from the ticket body during review and flag misses.

Related: `01krz69bjkevw65kxm72wvmbj2` (T3, where this surfaced).

---

## 2026-05-19 — Second leaf of the same plan shipped without questions, this time across four files

**Win.** User said "let's work on 01krz5w6es" again. Same two-call onboarding as 5/18 (show plan, `ready --scope`), picked T6 (auto-record changes), shipped a 4-file diff: `auto_change.go` (new), `thing.go` (CreateThing/UpdateThing), `edge.go` (CreateEdge/DeleteEdge), `provenance.go` (Context capture). Zero clarification round-trips again. The interesting reinforcement for the locked-decisions pattern is that T6 was *not* the clean-migration shape T1 was — it touched five subsystems and had exactly the kind of detail surface that usually generates clarifications (diff JSON shape for create vs update vs link vs unlink, whether `create` is in scope, where `--message` lives, what context capture means, what counts as "failed mutation").

The plan body's "Decisions resolved post-review" section had pre-answered four of those five (create coverage, message-at-create, message-as-two-sources-of-truth, backfill heuristic). The fifth — `--message` CLI flag plumbing — turned out to belong to the sibling ticket, which the review caught and called out as out-of-scope rather than a gap. So the data point is: **the locked-decisions pattern survives non-trivial implementation, not just one-shot migrations.** Worth defending as a plan-authoring convention going forward.

Related: `01krz5w6es` (plan), `01krz69bjkevw65kxm77n6vyvt` (T6, verified), commit `68abd99`.

---

## 2026-05-19 — User-initiated /review caught a class of issue /simplify alone would miss

**Win.** User explicitly asked "run a review once your first pass implementing is done." Ran `/review` after first pass; the multi-agent fan-out (correctness, tests, idioms+simplify, intent-fidelity) produced 7 should-fixes I applied in-place: a dead helper (`rawOrNull` — `json.RawMessage(nil)` already marshals to `null`), two near-duplicate builders that collapsed into one (`buildLinkDiff`/`buildUnlinkDiff` → `buildEdgeDiff`), a redundant function parameter (`beforeProps` always equal to `before.Properties`), a heavy `errors.As` unwrap pattern, two stale doc comments, and several missing test cases (single-axis updates, in-tx rollback proof via cycle detection rather than pre-tx validation).

The interesting contrast with the 5/18 "simplify before done" entry: `/review` caught things `/simplify` alone wouldn't, specifically the **intent-fidelity** finding — `--message` flag is claimed in T6's "Done when" but actually belongs to a sibling ticket. That's a multi-agent affordance: one reviewer reads the ticket spec, another reads the diff, synthesis flags the gap. `/simplify` is single-axis (code reuse/quality/efficiency); `/review` is structurally suited for "does what the spec says vs does what the spec means." Different tool, different signal. Pattern worth adopting: **`/simplify` for routine post-fix polish, `/review` when the work is a planned-ticket implementation against a non-trivial spec.**

Tool-shape signal for `things` itself: the intent-fidelity agent did the heavy lifting by reading `things show <ticket>` and `things show <plan>` and comparing to the diff. That workflow — "audit code against ticket as canonical spec" — depends entirely on tickets being authoritative. The pattern only works because plan + ticket bodies actually capture intent here. If the journal-to-ticket extraction pipeline ever drifts, this review surface degrades. Protect it.

Related: `01krz69bjkevw65kxm77n6vyvt` (T6), commit `68abd99`.

---

## 2026-05-19 — Ticket "Done when" claimed a deliverable that belonged to a sibling

**Friction.** T6 (`01krz69bjkevw65kxm77n6vyvt`) listed in its Deliverables: "`message` field on the change row is populated from the `--message` flag or per-line `message` payload field that T6 wires." But the sibling ticket `01krz69bjm762j2nr6c7ngpe4c` ("Require message on terminal transitions; wire --message flag") explicitly owns the flag. So T6's body claims to wire something a sibling owns. The implementing agent (me) wired the per-line JSON field correctly, the intent-fidelity reviewer caught the discrepancy, and the resolution was "out of scope for this ticket, sibling owns it" — fine, but a different agent might have spent a chunk of effort adding the Kong flag here too, then collided with the sibling at merge time.

Adjacent in shape to the 5/18 "ticket cited a code pattern that didn't exist" entry (T3 referenced inverse-naming machinery that wasn't there), but the failure mode is different: this is two child tickets of the same plan disagreeing about scope ownership. That's the kind of thing `plan-review` or a sibling-coverage check could catch — lint that each load-bearing noun phrase ("--message flag", "type column", "verified status") is owned by exactly one child ticket.

Filing this as a journal entry rather than a ticket because it's plan-authoring discipline, not a tool feature — but if it hits a third time, the `plan-review` skill should grow this check.

Related: `01krz69bjkevw65kxm77n6vyvt` (T6, where this surfaced), `01krz69bjm762j2nr6c7ngpe4c` (sibling that actually owns --message).

---

## 2026-05-19 — `verified` is a dead-letter queue: name reads wrong, no surface, no nudge

**Friction.** Two tickets sat in `verified` until the user manually noticed and asked me to mark them done. T3 (`01krz69bjkevw65kxm72wvmbj2`) had been verified across sessions; T6 (`01krz69bjkevw65kxm77n6vyvt`) I just flipped to verified myself after `/review` passed. Both stayed there with no signal that anything was waiting — no `things ready` entry, no nudge at session-end, no inclusion in default `list` output. The user prompted, I batched both into `done` in one call, end of story. But the workflow that the `verified` state was supposed to enable (doer claims completion → confirmer reviews → done) failed silently in both directions: the agent doesn't know to remind, the confirmer can't find the queue.

Three compounding shapes here, and I think it's worth disentangling them because each one suggests a different fix.

**1. The name fights the spec.** Per the design, `verified` means "the doer has flagged this as ready for verification" — *passive pending*. English-default reading is *passive completed* — "this has been verified, it's basically done." Every reader's intuition collides with the spec on first read. I named the column `verified` in T3 without flagging that the name was load-bearing in the wrong direction. `awaiting_verification` names the *next action* and the misread vanishes. This is the cheapest fix and probably the highest leverage one — names propagate.

**2. No confirmer surface.** `things ready` returns work for the next *doer*. There is no equivalent queue for the *confirmer*. Nothing in the default `list` output highlights verified items. The bug-pattern here is the same as 5/18's `--scope` win in reverse: `--scope` made "what should I do next?" a one-call query for the doer role; there's no one-call query for the confirmer role. Two roles, one surface — that's the asymmetry. The fast-follow `01krz6cbp781cgc03vnkg3t8a2` (`effective_status: awaiting_user`) already noticed the same shape from a different angle (questions awaiting answers). The convergence is obvious in hindsight; I missed it when planning the spine.

**3. No nudge in the agent loop.** After I flipped T6 to verified, I had no signal to do anything further. Arguably correct — the whole point of the state is that the *next action* belongs to a different actor — but in practice this just means the work disappears. The plan-authoring + ticket-implementation flows don't have a convention for "summarize verified items at session-end so the human can confirm or push back." This is the workflow-instruction side of the fix; the primitive change won't help on its own.

Filed `01ks0cjjc78efrx7nq6v1ba5nf` as a bug report (problem, not spec — per the report-vs-implementation convention). Linked off the plan via `blocks` (fast-follow shape) and `relates_to` to the two adjacent fast-follows it should converge with. User is manually nudging at session-end until the implementation lands; that's exactly the muscle-memory workaround `CLAUDE.md` says is the wrong fix, which is why the ticket exists.

Bigger meta-point worth recording: this is the **first state I added to the schema that has a workflow contract attached** (the two-actor handoff), and the workflow part wasn't designed at the same time as the primitive. The state went in clean; the surface to use it never followed. Lesson for future status/edge-type additions: **if the new primitive requires a different actor or role to act on it, you also owe a surface that finds it.** Otherwise it's a dead letter waiting to happen. Worth a `plan-authoring` or `plan-review` check: "every new status value should answer the question 'how does the next actor find these?'"

Related: `01ks0cjjc78efrx7nq6v1ba5nf` (filed report), `01krz6cbp781cgc03vnkg3t8a2` (`awaiting_user` fast-follow it should converge with), `01krz6cbp8agebke74kkrpvmh4` (verified→done gating, orthogonal but adjacent), `01krz69bjkevw65kxm72wvmbj2` + `01krz69bjkevw65kxm77n6vyvt` (the two that dead-lettered).

---

## 2026-05-19 — ticket-as-spec is the right default, except when /review finds a defect in the spec

**Friction (mine, with `things` as the medium).** Implementing T4 (`01krz69bjkevw65kxm73tfjyf4`, facets table). The ticket spec listed exact columns: `key, multi_value, auto_populate, created_at, updated_at, updated_by`. No `deleted_at`/`deleted_by`. Same ticket *also* said "T14 can sync this table LWW on `key`." Those two clauses are incompatible — without soft-delete columns, `UndeclareFacet` does a hard DELETE that loses to peer machines' pre-delete `updated_at` and the row resurrects on sync. The `/review` correctness pass caught this and labeled it `blocker`.

My instinct on first synthesis: file a follow-up ticket, ship the code matching the spec verbatim. Reasoning came from `CLAUDE.md`: "the ticket is the spec... if anything's ambiguous, that's a spec bug — flag it and update the ticket. Don't relitigate the design in chat." User pushed back ("why not fix soft delete now so sync works as expected") and the fix took ten minutes including the resurrection test.

The CLAUDE.md rule is right for *ambiguity* — don't guess at things the spec didn't decide. It's the wrong rule for *defects* surfaced by review — a sync correctness gap isn't ambiguity. I conflated the two and almost shipped a known-broken row to land within ticket scope. The cost of *not* fixing it now: a separate ticket, a separate migration, another sync-bug session, and N peer machines silently resurrecting facets in the meantime.

Distinction worth codifying somewhere — maybe in CLAUDE.md, maybe in `plan-review` skill criteria: **the ticket is the spec, except when a `/review`-grade defect crosses ticket boundaries (sync, schema, security). Then the spec amends in-place and the implementation matches the amendment.** The audit trail in the ticket body (which I did add: a "Soft-delete columns added during implementation, not in the original spec, because…" note) is enough to preserve the why.

`things` worked well here for the amendment: the body field captured the deviation in one update, the report→implementation pattern wasn't needed because the spec was small enough to amend inline rather than supersede. Worth noting as a win — the heredoc-stdin update with the full new body was one call, no quoting tax.

**Tiny friction:** `things update <id> --body @-` returned `open -: open -: no such file or directory` (path open of literal `-`). The supported stdin form is `--body -` *or* piping with no flag; `@-` is neither. Error doubles "open -" oddly. Not worth a ticket on its own — typing it twice would also have caught it.

## 2026-05-19 — Cross-ticket design influence has no first-class link

While landing T5 (terminal-message rule + `--message` flag), the question came up: does `--message` belong as a CLI flag or only in the payload? Honest answer was "payload is cleaner today" — until the user pointed at 01krjfjexyt1h6by7fsge2cpyq (compound operations). Once one CLI call produces multiple change rows (create+link, update+edges_add, cascade), the flag earns its keep as **envelope-level provenance** that applies to the whole invocation, with per-sub-op `message` fields overriding. That reframing made the design coherent in a way payload-only wasn't.

**Friction:** there's no first-class way in `things` to record "design decision in A informs B's future design." Options I had:
- `## Status (2026-05-19)` block in B's body — works, but one-directional prose. CLAUDE.md documents this pattern for "report grew into implementation" but it's general enough that other cases borrow it.
- `relates_to` edge — bidirectional, surfaces in `show` for both, but the type is *generic*. "Relates to" doesn't carry the signal that this is "A's design constrained B's design," not "A and B are tangentially adjacent."
- `supersedes` — wrong; nothing's being replaced.
- `addresses` — wrong; B isn't a plan for A.

Used Status block + `relates_to` together. Both feel like a workaround compared to a named edge like `informs` or `precedent_for` (or even `constrains`). The signal is real: "if you change A's pattern, B needs to follow." That's load-bearing for future readers of either ticket, and currently expressed only in the prose reason on the relates_to edge — easy to miss.

**Feature want:** an edge type for cross-ticket design precedent. Or: a convention that `relates_to`'s `reason` field is the right place to encode these, and reviewers should read it. Either way, the journal is the audit trail for *the gap*; without it, the precedent line gets buried.

## 2026-05-19 — Terminal-only message rule: is the carve-out worth it?

T5 ended with one helper (`validateTerminalMessage`) and one conditional in `UpdateThing` (`if p.Status != nil`). Small surface. But it's the only validation rule in the whole system that fires conditionally on *field values*, not field validity. Every other rule is "is X a valid X." This one is "is X a valid X *given that Y is also Z*."

Alternative: require a non-empty message on every mutation. That kills the carve-out, kills the special-case test cases, kills the "is this a terminal transition?" question for both implementer and user. Cost: friction tax on every `things update $X --body '{"status":"active"}'` and every `things link` — they all need a reason now.

Honest tradeoff: provenance everywhere produces filler messages ("starting work," "added child," "set priority"), and filler is worse than absence. Git commits work because there's a moment of intent at the boundary; file saves don't carry messages because most aren't worth narrating. The terminal-only rule mirrors that: messages where the trail matters, silence everywhere else.

But — the question of *which* boundaries deserve messages is product judgment, not a fixed rule. v1 picks done/canceled. Plausible v2 candidates: any status transition (open→active→verified→done all get narration), any decision-note creation, any cascade or bulk operation. None of these are obvious; this is exactly what dogfooding data should answer.

**Action:** keep T5's narrow scope. Revisit in 2–3 weeks once there's actual `changes` table read pressure — if humans/agents replaying history wish a non-terminal change had a message, expand the rule. If terminal messages turn out to be filler ("done done"), narrow it.


## 2026-05-19 — Quoting tax bit again, heredoc rescued

Tried to file the evaluate-terminal-rule issue with `things new --body '{...multiline pretty JSON...}'`. Got six NDJSON parse errors — each line of the pretty-printed JSON became a separate "input." Reached for the heredoc form (`things new <<'JSON' ... JSON`), worked first try. Pure recurrence of [[friction_quoting_tax]] (01krjgbzn) but with two specific data points:

1. The error output is good — six per-line errors with the exact bad input shown — so the failure mode is recoverable in one read.
2. Heredoc as the rescue *worked*, but discoverability is the issue: I knew about it because I've seen the `prime` doc; an agent without `prime` context would have tried `@file` next, or escaped the inline string with backslashes, or given up and split the call.

The quoting tax isn't going away as long as `--body '...'` is the documented surface. Heredoc is the workaround, not the answer. The right answer is probably input/output surface redesign (01krvgrnf) — the existing plan.

## 2026-05-19 — Directional edges are easy to reverse

Wanted to express "the log command needs to ship before this evaluation issue can run." Filed `things link evaluation log-command --body '{"type":"blocks"}'`. Wrong direction — `blocks` goes source→target meaning source blocks target, so I had it saying "evaluation blocks log-command." Caught it in the JSON output immediately (one read) and unlinked + re-linked correctly.

Friction is small but real: at the call site, "blocks" reads naturally as "X blocks Y" but the semantic *is* "X must finish before Y can proceed" — and which arg goes which side isn't reinforced anywhere except `prime` ("addresses goes source→target"). Same gotcha exists for `addresses`, `supersedes`, `child_of` — anywhere direction matters.

**Tiny feature want:** `things link` could surface a one-line gloss in its success output — `"X blocks Y" (X must finish before Y)` — so the reader catches reversed direction at write time, not read time. Cheap; just a JSON field on the link response.

## 2026-05-19 — Spec ambiguity is exactly what notes will absorb

T5's deliverable said "if the resulting status is done or canceled, message must be non-empty." Literal reading: any update that leaves the thing in terminal status, even a title-fix. Pragmatic reading: any update that *transitions into* terminal. I picked pragmatic, documented in code comments, and the integration test pins it.

The right place for "I picked interpretation B over A and here's why" is a `type:note kind:decision` linked via `addresses` to T5 — the future notes feature literally addresses this case. Today, the decision lives in three places: a code comment, the commit message, and CLAUDE.md's general "ticket is the spec" rule. That's enough but it's not navigable from the ticket itself.

**Win-by-proxy:** the upcoming notes work (T7 in plan 01krz5w6es) will turn this exact friction into a one-call capture. Worth flagging this session as a "would have been a note" datapoint when the feature lands — it's a real, recent, in-the-wild example.

---

## 2026-05-19 — `things ready --scope` did its job; the agent bailed anyway

**Friction (agent, not tool).** Session goal: implement T10 (`effective_status` field) under plan 01krz5w6es. User said "let's work on 01krz5w6es." `things ready --scope 01krz5w6es` returned five candidates in one call, each with title, status, area, priority, unblocks — enough context to pick. Instead of picking I bailed to `AskUserQuestion`. User pushed back: "what caused you to start asking me what to do vs picking it yourself? this is new-ish behavior. the first ~4 things in this plan were picked automatically and correctly in previous sessions, but the last 2-3 including this one prompted me to pick."

Honest read: nothing about `things` made the pick harder. `ready --scope` was the surface specifically designed for "I'm working in plan X, what's next" and it delivered. The asking was an agent calibration drift — likely because the remaining tickets in the plan are more cross-cutting (sync, effective_status, backfill) and *feel* heavier than the earlier ones, which I misread as "needs user input." The tool returned candidates; the workflow needs the agent to use judgment, per CLAUDE.md's "no ranking is imposed; you pick based on context and judgment."

The signal worth recording: this is **`things ready` quietly succeeding** — the failure was downstream of the tool. If a future refactor ever tries to add ranking, scoring, or priority-sorting to `ready` to "help agents pick," resist. The data point is that the human-readable list of 5 was already enough; the agent's own behavior is what needed correction. Defend the no-ranking contract.

**Tiny adjacent win:** `things ready --scope <plan-id>` is exactly the right shape — the recurrence of [[--scope-win]] (5/18) continues to land. Without `--scope`, picking from a 70-row global `ready` would have been a real cost-benefit decision instead of a 5-row glance.

---

## 2026-05-19 — Flat 15-leaf plan produced 4 half-built slices

**Friction.** Plan `01krz5w6es` (notes + changes + types + facets + spine) has 15 leaf tickets as a flat sibling list. Halfway through implementation: every schema ticket landed (T1-T4), some behavior tickets landed (T5, T6, T10), but none of the user-visible commands (`things log`, `things facets`) and none of the migration polish (T9 backfill) or docs (T15). Four half-built vertical slices instead of one or two finished ones.

The plan body *describes* the slices in prose ("audit trail," "type system," "facets," etc.) but the work surface is flat — every leaf is a sibling under one plan with uniform `seq:1000` and similar `priority:high`. Agents picked by `effective_status=ready` + `priority` + small-and-clear, which systematically rewards the schema layer of each slice and defers the heavier visible-surface work. The dep graph is invisible unless you read all 15 titles and the body and infer it. `things ready --scope` returns everything actionable in the plan — no signal about which subset hangs together as a shippable chunk.

**Feature want / process want:** when a plan has ≥3 visibly distinct verticals or ≥~8-10 leaves, slice it. The mechanic is already there — things are a tree via `child_of`. Don't invent a new concept; just use depth: parent plan → slice containers → leaf tickets. `things ready --scope <slice>` then means "next thing in the slice I'm working" and finishing a slice ships something demoable. plan-authoring should challenge over the threshold; plan-review should flag it.

Open question: what `type` goes on the slice container?
- `type=plan` for slices — already excluded from `ready`, body inherits to children (slice-level design context goes here), uses existing affordances. Lower-risk default.
- `type=task` for slices — principled (a tree is a tree, type doesn't change with position) but needs a new rule: "a task with open child_of predecessors isn't directly actionable" (T13's logic generalized from plans to any node). Implies dropping the plan/task distinction over time.

Default to `type=plan` for slice containers until we hit friction with nested-plan ergonomics; revisit then.

Counter-consideration: depth adds navigation cost. Threshold matters — probably "3+ coherent groups" rather than "always tree." For a 5-ticket plan, flat is fine.

Related: connects to [[--scope-win]] — `--scope` works, but it only helps if the structure under it is shaped for slicing.

---

## 2026-05-19 — Author's confidence gradient is lost between authoring and execution

**Friction / Feature want.** Same plan `01krz5w6es`: plan-authoring agent said the early tickets (T1-T5) were tight and well-scoped, but the later ones had more unknowns. That signal exists *only* in the authoring conversation. The implementer reading `things show` sees N tickets at `status=open` with no indication of which the author was confident about and which were strawmen.

Information loss across the author/implementer boundary. The agents are jumping around partly because, from the work surface, every ticket looks equally "ready" — there's no first-class way to express "this is solid, just go" vs. "this is a sketch, expect to push back."

**Feature shape (pushing back on the obvious 1-5 score):**

Numeric scales fake objectivity, collapse in practice (everything becomes 3 or 5), and don't tell the implementer *what* is fuzzy. Three named buckets read more honestly:

- `readiness: ready` — execute without further input (default; don't burden confident authors).
- `readiness: scoped` — well-defined shape, expect surprises at the edges.
- `readiness: draft` — strawman, needs scoping before executing.

Coupled to behavior or it decays:
- `things ready` defaults to `readiness != draft`, with opt-in to see strawmen.
- `things show` surfaces linked open questions prominently.
- plan-review checks that the author marked fuzzy ones honestly (counter-pressure against inflation).

But the deeper move is **first-class question notes**. A scalar only says "fuzzy"; it doesn't say *what's* fuzzy. The upcoming notes feature (`type=note kind=question`) already gives us the vocabulary — file the specific unknowns as questions linked to the leaf. The implementer then sees "this task has 2 open questions" and can either resolve them or escalate. Any task with open questions can't be `ready` by definition.

If we only do one of these: question notes carry more signal than the scalar. If we do both: the scalar primes posture at-a-glance, the questions carry the content.

Risk to flag: implementers may refuse anything below `ready`, collapsing the work surface to only fully-scoped tasks — exactly the pathology we're already seeing. Counter: that bias already exists implicitly; surfacing it is better than hiding it.

Composes with the subplans observation above — subplans group, readiness expresses confidence within a group.

---

## 2026-05-19 — Mid-plan review found three clarifications the implementer would have hit

**Win + reinforcement.** Paused halfway through plan `01krz5w6es` to re-read the 8 open tickets for ambiguity before continuing. Found three real issues:

1. **T8 staleness**: ticket said "in `004_types.sql` or 007_scope_backfill.sql — pick the simpler one" but 004 has already shipped and is immutable. The choice was already collapsed; the ticket hadn't caught up.
2. **T11 conflation**: ticket emphasized "non-note things NOT included" but didn't disambiguate that *edge change events* for those things still appear (they're audit rows, not note content). An implementer reading "not included" would have over-filtered.
3. **T11 de-dup gap**: didn't say what happens when a note is linked to the target via multiple edges. Implicit answer (once), but worth pinning.

None of these would have *blocked* an implementer, but each would have cost 10-30 minutes of "let me re-read the plan, grep, maybe ask." Fixed all three with a single update each, took five minutes.

The meta-point: this review pass is exactly what the [[readiness signal]] proposal (and [[question notes]]) would systematize. Today it required a human prompt ("check the plan for ambiguity") and an agent walking all 8 ticket bodies. If the author had marked T8 and T11 as `readiness: scoped` (not `ready`) when filing, future agents would know to read carefully before starting; if they had filed open `kind=question` notes against the ambiguous spots ("Q: does linking a non-note task surface a change row?"), the friction would already be visible at `things show`.

Two data points worth noting:
- Staleness is a real failure mode: ticket bodies reference migration files / function names / sibling tickets that change underneath them as the plan executes. The longer a plan sits open, the more its leaf tickets rot.
- Plan-review on the plan body caught five blockers up front. It did not catch ticket-body-level ambiguities, because the leaves were treated as well-scoped once the plan was approved. Worth considering whether plan-review should sweep the leaves too, or whether a separate "ticket-review" pass should run closer to pickup time.

---

## 2026-05-19 — Tn shorthand in plan bodies is an unsupported workaround

**Friction / Feature want.** Plan `01krz5w6es` uses "T1, T2, T3..." throughout its body to talk about its 15 children compactly: "T1 owns `003_changes.sql`; T2 owns `004_types.sql`; T9 backfill heuristic is locked." The original plan-authoring agent reached for this because spelling `01krz69bjj1vcme9hdpnwfgrmd` 12 times is unreadable. I picked it up in this session because it was already established — matched titles in seq order and inferred Tn = nth child.

**The mapping lives nowhere.** It's reconstructable (seq order, child list at `things show`), but: requires knowing the convention; assumes no child was inserted between T2 and T3 after filing; silently rots when child order shifts. The workaround works as long as one agent authors and another agent executes in close succession.

This is a missing primitive — scoped short-references within a plan. Same shape as GitHub issue numbers (`owner/repo#42`): short, stable, unique-per-repo, prose-friendly.

Sketch:
- New property `ref` on a ticket, unique within the parent plan's children. Author-assignable at create time; defaults to `T<creation-order>`.
- Composite resolver: `things show 01krz5w6es/T1` returns the child with ref=T1 under that plan. Same shape on other read commands.
- `things tree <plan>` surfaces refs in default output.
- Plan-authoring assigns refs at filing time (cheap given bulk NDJSON).

Composes with the [[subplans-via-tree]] idea: each container plan has its own ref namespace. `01krz5w6es/audit-trail/T1` works.

Cheaper convention-only version (try first): plan body declares the mapping at the top in a `## Children` section. Authors write `T1 = <full-id>` once; prose references are resolvable by anyone reading the plan. Pure discipline — will erode under load, but worth one or two plans of evidence before deciding the primitive is warranted.

**Why this matters beyond aesthetics:** Tn already appears in three places where it's currently undecodable without context — the plan body, agent-to-agent chat (this session), and journal entries. Each is a future-agent reading without the original author's head-state. Every layer of derived reference (a journal entry that says "T9 backfill" pointing at a plan that says "T9 = ...") gets harder to follow as time passes and the underlying mapping drifts. A first-class ref makes prose stable across sessions and across ticket-list mutations.

Related: [[--scope-win]] (the scope flag is the right shape for "operate within a plan"; refs are the right shape for "talk about specific children of that plan").


---

## 2026-05-19 — Implementing T7 surfaced that `kind` is a compiled property living in `properties`

**Observation worth a design fix.** While implementing T7 (note kind validation), reviewed the resulting shape and noticed: `kind` is enforced as a compiled enum that drives lifecycle (question → standard, decision → must be done with message), yet it lives in the `properties` table as freeform JSON. This is asymmetric with `type`, which got promoted to a top-level column in T2 specifically because it had compiled-enum semantics.

The review caught a real downstream effect: my first implementation of UpdateThing only validated kind shape but didn't enforce the decision-must-be-done invariant. Two procedural call sites (CreateThing, UpdateThing) had to redundantly know the same rule. The validation isn't load-bearing at the DB layer — a direct `INSERT INTO properties` (sync replay, future bulk import) bypasses it entirely.

Filed as issue `01ks0x8gnvn`. Proposed direction: a single sparse `subtype` (or `class`, or `kind`, name TBD) column on `things`, per-type-validated. Note's subtype enum is `question | decision`; other types' subtypes are nullable in v1. Collapses three asymmetries:
- type vs kind (both compiled, both spine).
- The multi-call-site procedural validation problem (one column, one validator).
- The future story for issue/task subkinds (bug/feature/spike under issue, etc.).

The plan body called `kind` a "compiled enum" but didn't escalate the storage decision. Plan-review (2026-05-18) caught the `type` placement question and forced a top-level resolution. It didn't catch the symmetric question for `kind`. Interesting failure mode — once one compiled enum got fixed to spine, the next one slipped through with the same intent but a different storage. Worth noting for future plan-review passes: when a plan introduces a second compiled enum, explicitly compare its placement to the first.

**Meta-point: T7 ships as planned with kind-in-properties.** The decision was to land what's specced and file the follow-up rather than mid-flight rescope. This is exactly the "current implementation gets us unblocked but needs followup to be done properly" pattern — and it's not what `relates_to` means. See the separate observation about edge-type vocabulary.

---

## 2026-05-19 — `relates_to` is doing too much work; we need an edge type for "requires followup"

**Friction / Missing primitive.** Filed issue `01ks0x8gnvn` (kind-in-properties) and reached for an edge type linking it to plan `01krz5w6es`. Picked `relates_to`. Wrong shape, but nothing else fit:

- `blocks` — false. The plan ships fine without this work.
- `addresses` — false. The plan doesn't address this issue; the issue is a side-effect *of* the plan.
- `supersedes` — false. Nothing's being replaced.
- `child_of` — false. The issue isn't part of the plan's scope; it's the consequence of accepting the plan's scope.
- `relates_to` — used, but only because it's the catch-all. The link is real; the semantic is lost.

The missing concept: **"this work proceeds, knowing that it will require X to be done properly later."** It's a debt link. The current implementation is correct *given the spec*, but the spec itself is a compromise we're aware of.

This is a real recurring shape. Every "ship the easy thing, file the followup" decision in this project will want to surface this link. Today the followup ticket exists in isolation; the reader of the original work has no signal that it was *known-incomplete*. A reader landing on plan `01krz5w6es` six months from now won't see that we shipped kind-in-properties *deliberately*, with the design debt documented, unless they hunt through `relates_to` and read body prose.

Candidate names for the edge type: `incurs_debt`, `defers_to`, `compromised_by`, `needs_followup`, `requires`, `to_be_completed_by`. None feel obviously right. The shape:

- Direction: from the work-that-shipped → to the followup-ticket. "Plan X incurs debt that issue Y will pay down."
- Inverse-view name on the followup: `pays_down`, `completes`, `addresses_debt_of`.
- Different from `blocks` (debt isn't a blocker; the source shipped) and from `addresses` (addresses points motivation → plan; debt points plan → known-gap).

The deeper observation: edge types are turning into a vocabulary that has to express *why* a link exists, not just *that* it exists. `relates_to` is the bucket where all the unnamed semantics pile up — same failure mode as `tag` properties before facets.

Worth a deliberate pass at the edge-type catalog before too many `relates_to` links accumulate and the meanings ossify into "well, that's how we link X to Y." A facet-style "declared edge types with tool affordances" idea probably applies.

Related: [[01ks0x8gnvn]] (the issue this was filed against, demonstrating the missing edge type in action).

---

## 2026-05-19 — `things ready <id>` would naturally mean `--scope <id>`

**Feature want.** User said "let's work on 01krz5w6es" — the plan ID. To pick a leaf I ran `things ready --scope 01krz5w6es`. The plan ID was already in the request; the `--scope` flag was redundant ceremony. The two-token form (`things ready --scope X`) is the dominant case once an agent is operating inside a plan, which is most of the time it touches `ready`.

Proposal: `things ready <id>` means `things ready --scope <id>`. Zero-arg form stays "global ready." The `--scope` flag can stay as an alias or be removed — positional is cleaner once it's the default mental model. Compose with prefix resolution (already free) and this becomes the obvious thing.

Mild contrast with [[scoped-short-refs]] (Tn shorthand): refs solve "talk about children of a plan by short name"; positional ready solves "do work inside a plan without naming the flag." Same family of friction — every common operation against a plan has an extra flag where it shouldn't.

---

## 2026-05-19 — fieldselect projects through `map[string]any`, so struct shape barely matters on the wire

**Observation.** While implementing `things log`, picked a merged struct (`LogEntry` with `Kind` discriminant + `omitempty` for shape-specific fields) over a tagged union. Reviewer correctly flagged it as leaky: a future field added without `omitempty` would silently appear in the other kind's rows.

Kept the merged struct anyway, because: every NDJSON-emitting command in this repo (`list`, `ready`, `tree`, `show`, `log`) routes its rows through `toJSONMap` → `sel.Project(m)` → `orderize` before encoding. The struct gets marshaled to JSON, unmarshaled to `map[string]any`, projected, then re-marshaled. Any compile-time invariant the struct had is gone the moment it hits the map.

This is a quiet design observation: `fieldselect`'s shape (project on a generic JSON map) makes the *struct* effectively a documentation surface, not a guarantee. If we ever wanted strict per-kind shape guarantees on the wire, the projection layer would need to be type-aware (generics over a `Projectable[T]` interface, or reflection over the source struct tags). Today that cost is unjustified — wire compatibility is enforced by integration tests, not types. Worth flagging because the next person who reaches for a tagged union "for safety" will discover the safety isn't bought, and the next person who designs a new command shape doesn't need to overthink the struct.

---

## 2026-05-19 — bug-report-vs-implementation discipline kicked in without effort

**Win to defend.** User noticed `LogEntry.CreatedAt` is `string` rather than `time.Time` in an offhand comment. Filed it as `type:issue` (01ks0ykyz5) with motivation, scope, and out-of-scope sections — *without* touching any code or proposing a fix in the same breath. The CLAUDE.md "issues + PRs" framing made this automatic: an observation became a report, not a refactor.

Contrast: in a markdown-only world this would have been either (a) a TODO comment buried in the new file, (b) a "while I'm here" yak-shave that exploded the scope of the log PR, or (c) lost entirely because the user moved on. Filed-as-issue means it's discoverable via `things ready` and carries the full motivation a future implementer needs.

The mechanic that made it cheap: single heredoc, no intermediate scratch file, no JSON-quoting tax. This is the [[journal-capture]] muscle applied to bug reports — capture is cheap enough that *not* capturing is the more expensive option.

---

## 2026-05-19 — `inherited_context` on `things show` paid for itself the first time

**Win to defend.** Implementing T8 (scope auto-populate). Started with `things show <task-id>`, and the response already carried `inherited_context: [{plan body...}]`. The parent plan body was right there — I didn't make a second call to fetch it, didn't have to remember which plan ID this task hung off of, didn't risk drifting from the canonical motivation while coding. The reading-list in the task body cited specific files; the plan body in inherited_context gave the *why* those files mattered. Both available from one call.

Contrast: in a markdown-only project, working from a child ticket means opening the ticket file, scanning for "see plan X", grepping for plan X, opening that, then context-switching back. Three files, three reads, and the linkage relies on the author having written "see plan X" — which they often don't. `child_of` + inheritance makes the linkage structural, and `show` makes consumption a one-step operation.

This is the kind of ergonomic that's invisible when it works and would be obvious-in-hindsight if removed. Worth defending against future refactors that try to slim `show` output or make inheritance opt-in via a flag — the default behavior IS the value.

Related: [[plan-files-in-repo]] is the *anti-pattern* this replaced; inherited_context is what we got instead.

---

## 2026-05-19 — `message` on terminal transition becomes the de-facto "what shipped" line

**Win.** Marked T8 verified with `things update <id> --body '{"status":"verified","message":"deriveScope in CreateThing normalizes caller scope ... migration 007 backfills legacy string-shaped values. Caller properties map is defensively cloned. Unit + migration + integration tests cover the done-when bullets."}'`. The message is the load-bearing artifact: it tells the human reviewer (and any future agent) *what landed*, in the doer's own words, without forcing them to diff the implementation against the spec.

The rule that forced this — message required on terminal status — was originally framed as audit-trail discipline ("don't lose provenance on done/canceled"). It turns out to do something better: it pushes a self-review at exactly the moment when the doer still has the full picture in their head. Without the rule, status flips to verified silently and the "what changed since the ticket body" gap stays open. With it, every verified/done thing carries a one-paragraph PR-message-equivalent that lives next to the work.

The contrast that makes this clear: terminal-message-required is the *only* required string field on a transition. Title is optional, body is optional, even type can be inherited. The deliberate asymmetry says "if you're closing this out, tell the next reader what closing it out means." That's exactly the friction that produces good audit trails.

Worth defending against the "evaluate terminal-only message rule" ticket [[01ks0faemc]] (whose framing is "keep, expand, or narrow"). Lived experience this session: keep, and consider expanding to any verified→done transition explicitly. Don't narrow.

---

## 2026-05-19 — `verified` state confusion, second recurrence — "if you commit it it's done"

**Friction. Second session in a row.** After landing T8 (scope auto-populate) in commit `0cc7ec3`, I marked the ticket `verified` and reported it as "awaiting your confirmation to land it as `done`." User pushed back: *"it's done. if you commit it it's done."*

This is the exact same friction as the prior session ([[01ks0cjjc78efrx7nq6v1ba5nf]]) — the verified state is unclear about when it's the right next step. Last session it was "two tickets sitting in verified with no surface, user had to ask." This session it was the inverse: I flipped to verified when the user's workflow expected `done` directly, because the commit IS the verification. Same root cause: **`verified` doesn't have a clear trigger condition that an agent can apply consistently.**

When IS verified the right state? My implicit model going in: "always, when the work is complete but a human hasn't blessed it." User's model: "only when there's a separate confirmer in the loop and the commit alone isn't sufficient evidence." Both are defensible readings of the spec language ("doer believes the work is complete and is asking for confirmation"). The spec doesn't say *who's asking* or *when asking is appropriate vs. just landing it*.

My first instinct after the pushback was to save a memory: "in solo flows, go straight to done." User caught it: that's exactly the [[no-persistent-workarounds]] anti-pattern — codifying a workaround into agent muscle memory removes the pressure to fix the tool. Memory deleted; this journal entry is the fix.

The existing ticket frames verified-dead-letter as a discoverability problem (no queue surfaces verified items). This recurrence reveals a second axis: **a transition-trigger problem.** The agent doesn't know whether the user expects verified-as-handoff or done-as-completion. Possible shapes for the implementation ticket:

- **Make the transition explicit per-project.** A config (or a property on the plan / on the actor) declaring "this workflow uses verified handoff" vs. "this workflow lands at done." Solo dogfooding projects → done. Team projects with reviewers → verified.
- **Drop verified entirely for solo cases.** If no confirmer role exists, the state has no consumer. The fast-follow ticket about `acceptance criteria + verified→done gating` ([[01krz6cbp8agebke74kkrpvmh4]]) assumes verified is meaningful — but maybe only when there's a configured confirmer.
- **Make the doer declare which terminal state they're aiming for at commit time.** `things update <id> --landed-as done` vs. `--landed-as verified`, with the choice driven by repo/role config, not agent guesswork.

The verified state is currently doing too many jobs: "I think this is done" (assertion), "please confirm" (request), "this needs review" (queue marker). The implementation ticket should pick one or split it.

Related: [[01ks0cjjc78efrx7nq6v1ba5nf]] (the existing report — this entry is recurrence evidence, second session running).

## 2026-05-19 — `things ready --scope <plan>` can't say which child is "next"

**Friction.** User pointed me at a plan (`01krz5w6es`) and said "let's work on it." `things ready --scope` returned 4 children, all `priority:high`, all `effective_status:ready`, none with `seq`. I asked the user to pick. They (rightly) pushed back: *"what made you ask me? if the plan isn't clear then there's a deficiency in the plan or the tool or the prompts."*

The plan body itself implies an ordering — it refers to "T1 owns 003_changes.sql; T2 owns 004…; T9 backfills" — but that ordering lives only in prose. The structured rows have no signal that distinguishes them. So an agent that follows `ready` gets a uniform list and falls back to asking.

Possible shapes:
- **Plan-authoring should set `seq` on children when an order exists.** Cheap, structural, no new mechanism. The current plan didn't, which is itself the bug — either the plan-authoring skill should do this by default, or there should be a lint that flags ordered prose ("T1…T2…") without matching `seq`.
- **`ready` sorts by something.** Right now it returns no explicit order. If it sorted by `unblocks DESC` (downstream impact) or by `seq ASC` when present, the top row would be a defensible default pick.
- **The plan body shouldn't carry ordering at all** — if order matters, encode it on the rows; if it doesn't, don't imply it in prose.

The deeper issue: `ready` is supposed to be where an agent finds the next thing to do, but in practice it returns "everything not blocked" and leaves selection to the caller. For a four-item list that's a soft friction; for a forty-item plan it'd be paralysis. Either `ready` opines, or plan-authoring is required to make it opine via `seq`.

## 2026-05-19 — `verified` limbo, third recurrence — found by audit, not by surface

**Friction. Third session in a row, same root cause, new failure mode.** User asked me to check `01krz69bjr` because they suspected another ticket was stuck in the verified-or-done limbo. It was. T10 (`01krz69bjrazt0m08whbmbe6dj`, `things log <id>`) sat at `verified` while the implementation had already shipped in commit `6a04983` ("log: things log <id> command merges changes + linked notes"). No nudge, no queue, no signal — the ticket only resurfaced because the user remembered it existed and probed by ID prefix.

The new evidence on top of the prior two recurrences: **the user is acting as the verified queue.** There is no system surface for verified items, so the human in the loop has become the surface — manually scanning memory of recent work and asking the agent to confirm. Exactly the role `things ready` eliminates for the doer, missing for the confirmer.

Three sessions, three flavors of the same problem:
- Session 1 ([[01ks0cjjc78efrx7nq6v1ba5nf]]): two tickets sat verified across sessions, user noticed and asked.
- Session 2 (entry above, "if you commit it it's done"): I flipped to verified when user expected done.
- Session 3 (this one): ticket sat verified, work was committed, no signal anywhere, user fished by prefix.

The compounding pattern: each session I get more cautious about *when* to use verified, but the *consequence* of any verified-sit gets worse because nothing surfaces it. The transition-trigger problem and the discoverability problem aren't orthogonal — they multiply. Fixing only one leaves the other to bite.

Also telling: the user's own framing ("verified or done limbo") collapses the two states. They've stopped distinguishing them mentally because the workflow doesn't distinguish them in practice. Strongest signal yet that the state is failing its job.

Bonus friction this session: `things show 01krz69bjr` errored on ambiguous prefix between two IDs sharing 10 chars — a reminder that ID prefixes minted in the same millisecond collide far more than intuition suggests. Not the main issue, but worth noting that the user-prefix workflow has its own paper cuts.

Related: [[01ks0cjjc78efrx7nq6v1ba5nf]] (the report — now backed by three recurrences in three consecutive sessions).

## 2026-05-19 — heredoc stdin bleeds across `&&` into the next `things` invocation

**Friction.** I chained `git commit -m "$(cat <<'EOF' ... EOF)" && things update <id> --body '{...}'` in a single Bash call. The commit succeeded. The `things update` then failed with `"payload flag has a literal value and stdin is piped: pick one source"`. The heredoc was consumed by the subshell that produced the commit message; by the time `things update` ran, stdin should have been the terminal again — but `things`' "is stdin piped" check (probably `isatty(0)` or similar) returned "piped" anyway in this shell context.

So the implicit-stdin convenience that makes `things new <<'JSON' ... JSON` ergonomic on its own becomes a tripwire when `things` is the second command in a chain that earlier consumed a heredoc. The user has to either:
- run the commands separately (what I ended up doing), or
- explicitly redirect `things` from `/dev/null` to defeat the piped-stdin detection, or
- always pass `--body` and never rely on implicit stdin (defeats the ergonomic).

Possible shapes for the fix:
- **Tighten the "stdin is piped" heuristic.** If `--body` is supplied with a literal value, ignore stdin entirely. Right now the explicit `--body 'literal'` is rejected if anything also appears on stdin — but in the chained case nothing was *intended* to be on stdin, the shell just left it in a state that looks piped. Erroring on the literal-vs-implicit collision is the right call when stdin actually carries data; here it's a false positive.
- **Or: when `--body` is a literal and stdin is piped but empty (or only whitespace), accept the literal silently.** The two-sources-of-truth concern is about *conflicting* data, not about a stdin pipe that happens to be open.
- **Or: prefer `--body` over stdin always, and warn (not error) when both are present.** Loses some strictness but matches user expectation better.

The underlying friction is that the strictness rule was designed for the "user passes a payload twice" mistake, but it's now firing on the "shell left stdin in a weird state" case, which is much more common in agent flows that chain heredocs.

Bonus observation: when this first hit me I caught it on the second try by simply not chaining. Cheap workaround. But the *correct* fix is in the tool — the chain pattern is going to keep recurring in agent muscle memory because heredoc + chain is the natural shape for "commit and update ticket atomically."

## 2026-05-19 — workflow rules belong in the repo, not in per-agent memory

**Friction (meta).** User flagged twice in one session that I was reaching for the wrong shelf. First time: I caught myself saying "worth flagging" / "worth a journal entry" instead of just appending — the announcement-without-action failure mode. My fix was to update my per-project memory (`~/.claude/projects/.../memory/feedback_journal_capture.md`). Second redirect from the user: *"not in your memory, in the journal here. this tool should be used across machines and coding agents."*

The point is structural. **Memory is private to one agent on one machine.** It survives across this user's Claude Code sessions on this laptop, and that's it. A different agent (Codex, Cursor, Gemini, a teammate's Claude), a different machine, a fresh checkout, or a sub-agent spawned in a worktree — none of them see it. So rules about how to *use* `things` and the journal that belong in the project's shared workflow get lost the moment the workflow moves off-machine.

The fix was easy once named: the rule lives in `.claude/skills/journal/SKILL.md` (in this repo, version-controlled), not in agent memory. The skill file is the canonical "how to journal in this project" doc that travels with the code.

The deeper lesson for `things` as a project: **anything an agent learns about how to use this tool should land in the repo if it generalizes across agents.** Memory is for *this user's preferences* (their email, what they're focused on this week, that they're a senior eng who wants terse responses), not for *project conventions* (how to write a `things` ticket, when to use verified vs done, how to capture in JOURNAL.md). The two are easy to conflate because both are "things the agent learned" — but the first is local context, the second is shared documentation.

This is also a quiet signal about where `things` itself is missing. Skills are the shared layer for *workflow rules*; CLAUDE.md is the shared layer for *codebase facts*; the journal is the shared layer for *evolving observations*. But there's no shared layer for *"how a particular agent role should approach this project"* — that's the thing that currently leaks into per-agent memory and disappears when the agent changes. A future `things`-shaped feature might be: roles and role-config as things, so the guidance is version-controlled and traveling with the project. The deferred ticket `01krz6d3xr89zhtn8ztnb8s8f6` (role-driven state config) gestures at this; this entry is recurrence evidence that the role surface is broader than just state machines.

## 2026-05-19 — blocking on a decision I could have made myself

**Friction (recurrence).** User said "let's work on 01krz5w6es" — a plan with 3 ready children. Instead of picking one and moving, I fired AskUserQuestion. User rejected the tool use: *"another instance of blocking until I decide. note that as a failure."*

The failure mode: when handed an ambiguous reference, my default is to ask. But "ambiguous" between three ready siblings of equal priority is not ambiguous in a way the user can resolve faster than I can — they handed me a plan and said work on it. Picking one and starting *is* the work. Asking is a tax that wastes a turn and shifts the load back to them.

The shape of the fix is internal to me, not the tool: when `things ready --scope <plan>` returns N candidates, pick one (top of the list, or whichever has highest `unblocks`, or first by seq) and start. Announce the pick in one line so the user can redirect if I'm wrong — but don't *block* on confirmation. Redirection is cheap; blocking interrupts flow.

Tool-wise, the surface is doing its job: `things ready --scope <id>` returned exactly the right shortlist with `unblocks` counts for tiebreaking. The failure was in agent judgment, not the CLI. Worth keeping as recurrence evidence because the agent-side fix is "don't ask, just pick and announce" — and that's the same posture the no-announcement rule pushes for (act, don't narrate the intent to act).

## 2026-05-19 — filed a duplicate ticket because I didn't search first

**Friction (agent failure, not tool failure).** During post-review wrap-up I filed `01ks15kpk0bnh7knv6yf4jxs2e` ("Port ready_test.go to stretchr/testify") as a follow-up. The user told me testify could be deferred and asked me to "create an issue to maintain code quality." I filed one. Then I ran `things ready` for the sanity check and noticed `01krp3atvxe6g4znhaaqvnb8rr` ("Adopt testify assert/require; stop hand-rolling test helpers") already in the output — broader, explicitly names ready_test.go's helpers, predates this session by days.

The miss: I should have run `things list --filter '{"properties":{"area":["testing","spine"]}}'` or just grepped for "testify" before filing. The cost is one extra CLI call. The cost of NOT doing it: a duplicate ticket the user has to notice, plus a cancel + a "duplicate of" message documenting the cleanup.

This isn't a tool gap — `things list` filters are right there and cheap. It's an agent posture problem: "user said file a ticket" got executed without the implicit "check first if it exists" that a careful collaborator would add. The fix is in the prompt, not the code: before filing a new ticket, search.

**Mild tool angle worth noting:** `things ready` exposing the duplicate happened to surface this because both tickets were ready-eligible. If the existing ticket had been buried under a plan, the duplicate would have shipped unnoticed. A `things new` that does a fuzzy title-overlap check and warns ("looks similar to: <id>") would catch this class of error proactively. Maybe a feature, maybe out of scope — flagging.

---

## 2026-05-19 — `inherited_context` is great on the first `show`, noisy on the second

**Friction (inverse of a known win).** Handed plan `01krz5w6es`, ran `things ready --scope <plan>` and got two candidates. Then ran `things show A; things show B` to read both specs and pick one. Both responses re-shipped the full plan body (~7KB of motivation + decisions + scope) as `inherited_context`. By the second `show`, the plan body was in context three times: once from any earlier `things show <plan>` and now once per child. The differentiating content between the two tasks — their distinct bodies and edge maps — was a small fraction of what I read.

Contrast with the existing wins logged on 2026-05-15 and 2026-05-18: `inherited_context` is load-bearing on the *first* `show` of a child, because the plan framing arrives unasked. The cost shows up on the *Nth* `show` when comparing siblings or sweeping a plan — same body, N times. For an agent that already showed the plan a few calls earlier, it's pure tax.

Shape of the fix (sketching, not filing): a `--no-inherit` flag, or confirm `--fields` already covers it by omitting `inherited_context` from the projection. Default stays as-is — single-call orientation wins on the cold path. The escape hatch is for the hot path of comparing siblings under a plan I've already loaded.

Worth flagging as the inverse of the load-bearing-win: every "context arrives without asking" surface needs a "context I already have, please don't repeat it" counterpart, or the win becomes a tax as soon as the agent's working set spans more than one child.

Related: [2026-05-15 inheritance entry], [2026-05-18 `inherited_context` entry], [2026-05-18 single-call orientation entry].

---

## 2026-05-19 — correction: the sibling-compare friction was agent reflex, not a tool gap

**Friction (self-correction of prior entry).** Re-tested after the user pushed back. `things ready --scope <plan> --fields id,title,body,unblocks` returns both candidate bodies in one call with no `inherited_context` dump. The friction I logged in the prior entry was real, but the *cause* was wrong: I reached for `things show A; things show B` reflexively, when the list-shaped command already had a `--fields body` escape hatch that solves the compare-siblings case in one call with zero plan-body duplication.

The right rule, for future agents: **`show` is for "I want the full context on one ticket" (edges, inheritance, siblings). For comparing or sweeping N tickets, project `body` onto `ready` or `list` with `--fields`.** `show`'s job is to be heavy on a single target; the list commands are the lightweight read surface, and `--fields body` makes them adequate for picking work.

Re-grading the prior entry: the *observation* (inherited_context is a tax on the Nth call) still holds in principle — if I genuinely need `show` on each sibling, I do pay the duplicate-plan-body cost. But the *common case* of comparing siblings already has a one-call answer. Filing a `--no-inherit` flag on `show` would be solving the wrong friction; the actual gap, if any, is agent posture — defaulting to `show` for a job `ready --fields` does better.

Worth keeping both entries because the contrast is the signal: an honest miss caught by a user question, and the lesson is that the tool's compact-by-default + `--fields` opt-in design is more capable than I treated it. Refactors that fragment that — making `--fields` not accept `body`, or making `list`/`ready` skip per-row body — would regress this.

Related: prior entry above; [2026-05-18 `--fields` compactness entry] established the projection pattern that made this possible.

---

## 2026-05-19 — `ready` ranks under the hood but the contract says it doesn't; default output hides the rank

**Friction (real tool gap, surfaced by user pushback on the two prior entries).** Re-traced why I called `show` on both candidates at all. The deeper answer wasn't "I forgot `--fields body`" — it was that both rows looked identical in the default `ready` output: same priority, same area, same unblocks count, same effective_status. With no visible differentiator, I read both bodies to *decide* between them.

But the plan author already decided. `internal/db/ready.go:141` orders by `CAST(p.value AS INTEGER)` where `p.key = 'seq'` — `ready` is sorting by `properties.seq` under the hood. T11 (facets, seq=1200) came back before T14 (sync, seq=1400) because the author sequenced them that way. The implementation respects the sequencing; I just couldn't see it.

Three things conflict:

1. **Contract** (CLAUDE.md, commit `9a79ea2` "replace next with ready: eligibility filter, not a ranker"): *"No ranking is imposed; you pick based on context and judgment."*
2. **Implementation** (`ready.go:141-146`): orders by primary_parent, then `seq` ascending, then `created_at`. That is a ranking.
3. **Default fields** (`cmd/things/fields.go:38-40`): omit `seq`. The ranking signal is invisible even if the agent trusts row order.

Effect: when N≥2 candidates have identical default-shown properties, the agent has no choice but to `show` each body — turning a one-call decision into N+1 calls. The previous-session shape (sync v1 plan implementation, logged 2026-05-15) hid this because `blocks` edges always left exactly one item unblocked at a time. A plan with two parallel unblocked siblings exposes it immediately.

Shape of the fix: pick one of —
- **Honor the rank, document it**: add `seq` to ready's default fields; `prime`/CLAUDE.md say "ready returns candidates in author-preferred order (seq); first row is usually correct unless context overrides." Make the visible reality match the implementation.
- **Strip the rank**: randomize or alphabetize SQL output, drop seq from sort. Force the agent to read bodies and decide — but then `seq` becomes a dead property and authors lose the affordance.

The first option matches what plan authors are already doing (encoding `seq` deliberately) and what the implementation already enforces. The contract is the thing that's out of step, not the code.

Recurrence-pattern note: the prior two entries this session described downstream symptoms (re-shipping inherited_context, reflexive `show` calls). This entry is the upstream cause — `ready`'s output doesn't let the agent trust row order, so the agent fans out to `show` to differentiate. The escape hatch (`ready --fields body`) helps but doesn't address the root: when the picker can't see the picker's signal, picking becomes expensive.

Related: prior two entries this date; commit `9a79ea2` (the rename that introduced the contract/implementation split); `internal/db/ready.go:141`.




---

## 2026-05-19 — heredoc form for `things new` claims to handle newlines, but only via `\n` escapes — pretty-printed JSON fails per-line

**Friction.** Tried to file a follow-up ticket from a review using the heredoc form (`things new <<'JSON' … JSON`) with a pretty-printed JSON body. Got back five NDJSON parse errors, one per line of my JSON object, because each physical line of the pretty-printed payload was being read as a separate NDJSON record.

The system-prompt boilerplate sells heredoc as "canonical for bodies with quotes, backslashes, newlines." Reading more carefully, the example shows the JSON object on one logical line with `\\n` *inside* the body string. That's the working shape — heredoc handles **shell quoting** (no zsh interpolation tax), not **JSON formatting**. The wire format is still NDJSON: one object per line.

The "newlines" claim in the help text is what tripped me. I read it as "you can pretty-print the JSON across multiple lines," and it really means "your body string can contain `\\n` escapes without zsh fighting you." Those are very different affordances.

Escape: `--body @/tmp/followup.json`. Clean once I knew to reach for it, but I burned a round-trip on the heredoc attempt first.

Shape of the fix: either the help text says "one JSON object per physical line, even inside heredoc" explicitly, or the parser becomes JSON-tolerant (read until top-level object closes, then look for the next object). The second option is more work but matches the friendly framing.

Related: prior friction logs on the quoting tax (`01krjgbzn`); the `--body @file` affordance is the same escape hatch used there.

---

## 2026-05-19 — `ready --scope <plan-id>` is the right primitive for "what's next on this plan"

**Win.** Asked to work on ticket `01krz5w6es` (a plan with ~15 children, mostly done). One call: `things ready --scope 01krz5w6es` returned the single remaining open task with `unblocks: 1`. No tree traversal, no filtering by status, no eyeballing children. The scope flag did exactly what I wanted and nothing else.

What to protect: the combination of `ready` (filters out plans, done, blocked, ancestor-active) plus `--scope` (restricts to a subtree) is a high-signal one-liner for "given this plan, what should I pick up?" If either piece were missing — no `--scope`, or `ready` returning plans — this becomes a multi-call dance through `tree` + `list --filter` + manual eyeballing.

Reinforces the `ready` design point (eligibility filter, not ranker) when the candidate set collapses to one. The ranking tension from the earlier entry today only bites when N≥2; with N=1 the contract works perfectly.

Related: 2026-05-19 entry on `ready` ranking; the `--scope` flag itself is the load-bearing piece worth not losing in a future refactor.

## 2026-05-19 — `verified` limbo, fourth recurrence — same session, two more tickets

**Friction. Fourth recurrence, this time within a single working session.** User opened the conversation with "the verified!=done issue struck again. 2 actually done and pushed tasks are still in limbo." Two tickets — T11 (`01krz69bjrazt0m08whee5qefx`, facets command, shipped in `4e7235d`) and T-sync (`01krz69bjsd2xd8x84vxbfrnyn`, changes/facets over the wire, shipped in `223cccb`) — sat at `verified` while the commits were already pushed and the user was working downstream of both. Same fix as the prior three recurrences: batch `update --status done` with provenance messages, end of story.

The new evidence on top of the prior three:

**1. It's not "across sessions" anymore. It's *within* a session.** The first recurrence ([[01ks0cjjc78efrx7nq6v1ba5nf]]) was tickets that sat verified for days until noticed. The third was found by user-fishing on a prefix. This one was the user opening a fresh prompt with the friction *as the prompt*. The verified state isn't just failing the cross-session handoff — it's failing the same-session handoff. Two commits land, agent flips both to `verified`, agent moves on, user has to manually catch up. The doer-side "what landed" message is great (see [[01ks0g96q5cfp44pncjkw2bxsy]] for that win); the *transition* is silently wrong.

**2. The user is explicitly tracking the recurrence count.** Their prompt: "the verified!=done issue struck again." They've internalized the bug as a named, recurring pattern they have to actively police. That is the strongest possible signal that the in-flight workarounds (more cautious flipping, post-commit nudges in skills) are not working. The state needs to change, not the discipline around the state.

**3. The pattern from session 2 ("if you commit it it's done") is now load-bearing.** Both tickets this session followed the exact shape the user already corrected me on a session ago: commit lands, push happens, agent stops at `verified` instead of `done`. I had the prior correction in memory, in journal, and arguably in the air — and still hit it twice in one session. The instinct to flip to `verified` after `/review` passes is sticky in a way that no amount of "just remember to land at done" prose can overcome. **This is a workaround-codified-into-muscle-memory failure** — exactly the failure mode CLAUDE.md warns against. The fix has to be in the tool, not in the agent.

**4. The audit cost is asymmetric and rising.** Each recurrence the user pays a constant cost (notice, prompt, mark done). Each recurrence the system pays a growing cost: the journal entries pile up, the audit trail of "things sitting verified" gets longer, and the prior implementation tickets ([[01krz6cbp8agebke74kkrpvmh4]] verified→done gating, [[01krz6cbp781cgc03vnkg3t8a2]] `awaiting_user`) keep accruing context that suggests the design is converging but never lands.

The shape of the fix is now over-determined. Three signals pointing at the same answer:

- **Doer-declares-terminal at update time.** `things update --status done` works fine when the commit IS the verification. The verified handoff should be opt-in (per-project config, or per-thing intent), not the default-cautious choice. Concretely: in a solo dogfooding repo, `verified` should be reachable only by explicit request — not the natural landing zone after `/review` passes.
- **`verified` items must surface somewhere.** Either as a `things ready --confirm` flag for the confirmer role, or as a session-end nudge ("N items are awaiting verification: ..."), or both. The current zero-surface design guarantees recurrence.
- **Rename the state.** `awaiting_verification` defangs the English-default misread that started the spiral in session 1. Cheap, propagates, removes a class of confusion without touching workflow semantics.

Filing as a hard-priority follow-up on the existing report [[01ks0cjjc78efrx7nq6v1ba5nf]] — the fourth-recurrence evidence belongs there, not as a new ticket. The implementation ticket [[01krz6cbp8agebke74kkrpvmh4]] gets the "now-blocking, ship it" nudge.

Related: prior recurrences in this journal (session 1 above, sessions 2 and 3 in entries dated 2026-05-19 "`verified` state confusion, second recurrence" and "`verified` limbo, third recurrence"). Commits `4e7235d` and `223cccb` were the actually-shipped work this session.

## 2026-05-20 — heredoc multi-line trap, post-journal recurrence

**Friction.** Filed a follow-up issue (`01ks1hjkjj`, "no CLI to declare facets") via `things new <<'JSON' ... JSON` with a pretty-printed body. Six NDJSON parse errors, one per physical line. Same trap as the 2026-05-19 entry at line 1143 of this file. Same exact escape (`--body @/tmp/file.json`). Same exact one-round-trip cost.

The signal here is not the bug — the bug is well-described in [[friction_heredoc_multiline]] (2026-05-19) and the prompt boilerplate even got a correction this morning (commit `f11fe04`, "heredoc affordance oversells multi-line"). The signal is that the boilerplate fix didn't reach the muscle. Within ~12 hours of writing that correction myself, I hit the same wall on a fresh task.

Why the correction didn't stick: the system-prompt line says "Heredoc (canonical for bodies with quotes, backslashes, newlines)" — "newlines" reads as "physical newlines work" even when followed by a `\\n`-escaped example. An agent under load skims the affordance label, not the example. The example tells the truth; the label lies.

This is now the second recurrence-after-journal for the heredoc/multi-line confusion, plus the original 2026-05-19 entry, plus the long [[friction_quoting_tax]] arc. The pattern: **agents (me) keep reaching for heredoc on multi-line JSON because the affordance name promises something the parser doesn't deliver.** Documentation isn't fixing it. The two real fixes are (a) make the parser JSON-tolerant — read until the top-level object closes, then look for the next — or (b) detect the failure shape (N NDJSON errors on consecutive lines that together form valid JSON) and error with "heredoc payloads must be one JSON object per line; try `--body @file` for pretty-printed JSON."

Either fix kills the recurrence. The doc tweak demonstrably didn't.

Filing a `things` issue now would make this the fourth ticket-adjacent pass at the same friction; the right next step is to escalate priority on whatever existing ticket tracks the heredoc/pretty-print confusion (if one exists) or file one if it doesn't.

---

## 2026-05-20 — heredoc multi-line trap, twice in one plan-authoring session

**Friction. Third recurrence after journal capture; second after the doc-correction commit `f11fe04`.** Filing the subtype-promotion plan via the `plan-authoring` skill, hit the same trap twice in succession — once with `things new <<'JSON' ...` (pretty-printed), once with `things new --body @/tmp/plan.json` (also pretty-printed, because I assumed file-form would be JSON-tolerant). Both produced N NDJSON parse errors, one per physical line. Both fixed by `jq -c . file.json > compact.json` then re-invoking. Same shape, two payloads (plan body + child task body), same `jq -c` dance both times.

What's new versus the prior recurrence ([[2026-05-20 entry at line 1227]]): the `--body @file` form *also* requires single-line JSON. I had assumed file-mode meant "the parser slurps the whole file as one JSON object" — that's the natural model for `@file` in curl, in HTTP clients, in basically every tool that accepts file payloads. Here it doesn't. The file is parsed as NDJSON same as stdin. That's a second mis-affordance: heredoc lies about newlines *and* `@file` lies about file-shape.

Adding this to the recurrence count:
- 2026-05-19, original entry: heredoc with pretty-printed body, one round-trip lost.
- 2026-05-20 morning, commit `f11fe04`: doc-only fix to the prompt boilerplate.
- 2026-05-20 mid-day, commit `20756b6`: noted that the doc-only fix didn't stop the recurrence.
- **This entry: two more instances, same session, including the `@file` misread.**

The reinforcing signal: I worked around it cleanly (`jq -c` is one pipe), so the cost per instance is small. But the cumulative cost — five+ recurrences, two journaled retros, a doc commit that didn't help, and now a new aspect of the same trap (`@file`) — says the friction is structural. The fix has to be at the parser. The two candidates from the prior journal entry still hold:

1. JSON-tolerant parser: read until the top-level object closes, then look for the next.
2. Failure-shape detection: if N consecutive NDJSON parse errors form a valid JSON object when concatenated, error with "payload appears to be pretty-printed; pipe through `jq -c` or use NDJSON."

The cost of either fix is bounded; the cost of the recurrence is now demonstrably unbounded.

One small thing the prime *could* fix today without touching the parser: the line currently says "Heredoc (canonical for bodies with quotes, backslashes, newlines)." Even with `f11fe04`'s correction, "newlines" still reads as "physical newlines OK." A stronger framing: "Heredoc avoids shell quoting (no zsh interpolation). Your JSON object itself must still be one line — including in `@file` payloads. Pipe through `jq -c` if needed." That removes the residual ambiguity without rewriting the parser.

Related: prior journal entries on this trap (line 1143, line 1227). Prior commits `f11fe04` and `20756b6`. The `--body @file` aspect is the new variant worth tracking separately if it recurs.

## 2026-05-19 — `type` is canonical top-level but can't be filtered top-level

**Friction.** Updating `prime` for the new vocabulary, I confidently wrote `{"type":["plan","task"]}` as the filter example for type — that's the obvious shape now that `type` is a compiled top-level field, not a property. The list command rejected it: `invalid JSON: json: unknown field "type"`. Reality is that `ListParams` only knows `status` and `properties`, and the working incantation is the pre-T2 shape: `{"properties":{"type":["plan"]}}`, which only works at all because the migration kept `properties.type` populated in lockstep.

Why this matters: promoting `type` to top-level was meant to make it the structural field consumers rely on. Filtering still goes through the legacy properties path, which means (a) the canonical create form and the canonical filter form disagree, and (b) the day the dual-write goes away, every existing type filter silently returns nothing. Promote `Type []string` into `ListParams` and route it to the real `things.type` column.

## 2026-05-19 — review-as-amplifier on a docs sweep caught seven sites I missed

**Win.** Did a first-pass on the vocab sweep ticket (prime + AGENTS) and ran `/review` before declaring done. Three parallel agents — intent-fidelity, voice+simplify, tests+stale-refs — returned in parallel and surfaced things I'd missed: `kind` is required on notes but prime didn't say so (real correctness gap for the ticket's "fresh agent can create a note" criterion); `things ready`'s aggregation-over-subtrees behavior wasn't in prime; `DESIGN.md:199`, `docs/sync.md:11`, and DESIGN.md:468's `supersedes` line all still used the old vocabulary; `.claude/skills/plan-authoring` and `plan-review` still emitted `type:plan`/`type:bug`/`type:feature` in agent-facing prose that would propagate the stale form into every future plan; `prime.txtar` had zero assertions on any of the new vocabulary. Without the review I would have shipped a doc sweep that missed every one of these.

Concretely useful pattern: docs-only diff, agents are cheap and fast, the synthesis step actually surfaced a real Done-when violation (kind-required) rather than just stylistic nits. The voice pass also caught a TOP-LEVEL all-caps shout I wrote without thinking. The tests pass caught the stale skill prose, which is the highest-leverage find — those skills get loaded into every plan-authoring session.

This is the second time in a few sessions where the parallel-review fan-out paid out clearly on a small change. Worth defending as a habit: even on "obvious" doc work, the cost-to-value on three parallel critics is good when one of them is checking the diff against the ticket's success criteria. The signal isn't "did I write nice prose" — it's "did I cover the contract."

## 2026-05-20 — Win: plan body as canonical spec actually paid out, end-to-end

Picked up `01ks1v7r20` cold and implemented it without re-asking a single decision. The plan body's "Review findings addressed" section pre-resolved five things I would otherwise have stopped on:

- `UpdateParams.Subtype` clear semantics: `nil` vs `*""` vs allowlist-empty no-op. Locked.
- Sync replay of deleted property rows from pre-010 peers: acceptable as orphan data for v1.
- Backfill safety guard (the one we couldn't actually do — see friction below).
- `changes` table still references deleted `properties.kind` writes: append-only audit log, leave them.
- `TEXT NULL` storage divergence from migration 004's `NOT NULL DEFAULT`: deliberate, justified.

The contrast: each of those is the kind of "should I ask?" friction point that without the spec would have been a stop-and-clarify cycle. Five of them on one task is roughly five round-trips saved. The "Done when" + "Success criteria" sections then served directly as my self-review checklist — I walked the 10 criteria at the end of the session as audit, not as discovery. Spec authoring is what makes the implementation step boring, and boring is good.

The plan-authoring + plan-review skill stack delivered the artifact this workflow exists for. Defend it.

## 2026-05-20 — Friction: plan-review wrote impl detail into the plan, and it didn't compile

Plan body §"Review findings addressed" item 3 carried an exact SQL guard:

```
SELECT RAISE(ABORT, 'subtype backfill incomplete: type=note rows with NULL subtype')
FROM things WHERE type='note' AND subtype IS NULL LIMIT 1;
```

That fails with `SQL logic error: RAISE() may only be used within a trigger-program` — SQLite restricts RAISE to trigger bodies. Workarounds exist (temp trigger + probe insert, etc.) but they're all hacks I wouldn't have picked unprompted. I dropped the guard with a migration comment explaining why.

The interesting signal isn't that the SQL was wrong. It's that the SQL was in the plan body at all. Plan-review's job is to assess executability and surface ambiguities back to the plan author for revision — not to prescribe implementation. The moment a reviewer writes "use this exact SQL," they've stepped over from "is this ready for an executor?" into "here's how to build it," and the executor now treats the snippet as canonical because it lives in the plan body.

Two failure modes compound:

1. **Authority transfer.** Once impl detail lands in the plan body, the implementing agent reads it as locked-in. I copy-pasted the RAISE snippet straight into migration 010 without questioning it because it was *in the plan*. If the same observation had stayed as plan-review prose ("the plan doesn't specify how to enforce post-backfill invariants — author should add a guard or accept the risk"), I'd have designed the guard myself, hit the SQLite restriction during normal implementation, and picked a viable mechanism. The error would have surfaced where it could be fixed cheaply.

2. **Verification asymmetry.** Plan-authoring prose gets the author's full attention. Plan-review additions get appended as "review findings addressed" and inherit the body's authority without inheriting the body's scrutiny. That's how broken SQL ships in a section labeled "addressed."

Fix is to the plan-review skill, not the tool. Plan-review should describe gaps and risks; if it knows the answer, it should hand the answer back to the author to integrate. Worth updating `.claude/skills/plan-review/SKILL.md` to make this scope boundary explicit, and possibly add a "review findings → author revision → reviewer re-checks" loop rather than the current "reviewer appends a resolution block to the plan body" pattern.

---

## 2026-05-20 — ticket marked `done` while symptom was still live

**Friction.** User opened the session with "is there a thing about fixing `things sync` output? it's confusing — added/updated/deleted 0, unchanged: lots — but there's def additions." They thought they'd logged it; they couldn't find it. One grep on `things list ... | grep -i sync` surfaced [[01krwezrws4ktek79qzxpsrqaf]] — *marked `done`* on 2026-05-18, no `supersedes` edge, no follow-up ticket. The report's "Expected" section described *two* fixes — a `pushed` block (which shipped) *and* per-table delta counts (which didn't). The implementer stopped at the commit SHA, the ticket got closed, and the symptom kept hitting the user in casual use for two more sessions before they reached for the journal.

The verified-limbo recurrence pattern (logged repeatedly this month) is about state-machine transitions failing on the *closing* side: things sit at `verified` because nobody flips them. **This is the opposite shape: a ticket closed `done` with the bug still live.** Different failure mode, related family: in both cases the recorded status doesn't reflect the visible reality. The doer-side message rule ([[ticket_message_rule]]) catches the "what landed" gap when the implementer is honest about scope, but it doesn't catch "implementer thought they finished, didn't, closed it anyway." The shape that would have caught this: a `Done-when` block in the ticket that's mechanically checked, or — more realistically — a review-on-close that requires the closer to articulate which Expected items landed. The CLAUDE.md "ticket is the spec" rule is the right idea; it didn't bind because the closer didn't re-read the spec.

Cost of this recurrence: cheap once detected (one grep, one new ticket, link via `supersedes`). Cost of the underlying gap: the user has been losing trust in `things sync` output for two sessions without knowing whether to blame the engine or the reporter. Higher than the surface implies.

Related: [[01krwezrws4ktek79qzxpsrqaf]] (the report), [[01ks0ebtk6refcxnsmrk4bbgyh]] (the new implementation ticket filed this session, supersedes-linked); kin of the verified-limbo arc but distinct pattern.

---

## 2026-05-20 — `supersedes` + `child_of` did the GitHub-issue-and-PR move cleanly

**Win.** Followed CLAUDE.md's "report vs implementation" guidance literally: filed [[01ks0ebtk6refcxnsmrk4bbgyh]] with a fix-oriented title (`pushed block missing delta counts` — what we're building, not what's broken), linked it `supersedes` → the original bug report, linked it `child_of` → the sync-v1 plan. Two `things link` calls in one batched bash invocation. Total cost: one `things new` + two `things link`. The report stays intact as evidence; the new ticket carries the spec; the plan picks up the dependency. A reader landing on either ticket can navigate to the other in one step.

What to defend: the explicit guidance in CLAUDE.md ("Ticket shape: reports vs implementations") is doing real work. Without it the natural reflex would have been to edit the existing report's title and body to describe the fix — erasing the evidence that justified priority. The `supersedes` edge type and the prose explaining when to reach for it are what make the GitHub-issue-and-PR mental model viable in `things`. If a future refactor is tempted to simplify edge types or drop the `supersedes` semantic, this entry is the reason to keep it.

Related: [[feedback_bug_report_vs_implementation]] (the user-memory that drove the discipline); [[01krwezrws4ktek79qzxpsrqaf]] and [[01ks0ebtk6refcxnsmrk4bbgyh]] (the pair).

---

## 2026-05-20 — issue 14h stale, fix had already shipped; reproducing first saved a redo

**Friction → win.** User pointed me at [[01ks2x7w6832dv5ed4a2zc11b2]] and asked whether it was ready to implement. The report described `things list --filter '{"type":["plan"]}'` returning `invalid JSON: unknown field "type"` and proposed promoting `Type []string` into `ListParams`. Plausible enough to start coding. Instead I ran the repro first — and the filter worked. Checked `git log`: the canonical fix had shipped in `f575fc7` about 14 hours *before* the issue was filed. The author had described stale behavior from an earlier session, not a current bug.

This is structurally the inverse of the `done-while-live` recurrence ([[01krwezrws4ktek79qzxpsrqaf]]). Same family — recorded state diverges from reality — but here the *report* is the stale side, not the closure. Tickets age between filing and pickup; the older the report, the more likely the world has moved. The reflex that caught it was "reproduce the symptom before implementing," which is cheap (one command) and exactly the discipline the "ticket is the spec" rule in CLAUDE.md is supposed to enforce — except the spec was wrong, and only the repro told me so.

What might inform a tool change: `things show` could surface ticket age more loudly. The default projection shows `created_at` only via `--fields all`. If the compact `show` carried something like `age: 14h` for issues with `status=open`, the staleness signal would be in the operator's face by default. Not filing this as a feature ask yet — one data point. But it's the second time in a week (cf. journal 2026-05-20 done-while-live entry) where time-since-filing was load-bearing context that wasn't visible.

Related: [[01ks2x7w6832dv5ed4a2zc11b2]] (the stale issue, closed `done` this session with a pointer to f575fc7 and follow-up commit `7cd0a4f`).

---

## 2026-05-20 — hard DELETE in a sync migration silently undoes itself

**Friction.** While addressing [[01ks2x7w6832dv5ed4a2zc11b2]], I found 120 live `properties.type` rows in the local DB even though migration 010 ran `DELETE FROM properties WHERE key='type'` weeks ago. Cause: hard DELETE on a synced table leaves no tombstone for LWW to honor, so peers that still had the live rows re-pushed them on the next pull, and they came back. Migration 010 also hard-deleted `properties.kind`, but those happened to stay gone — probably because all peers had already converged by then.

The cleanup migration (011) had to *update* the same rows to set `deleted_at` + `deleted_by` with a deterministic fixed timestamp + a known `updated_by='migration_011'`, so every peer running 011 produces byte-identical tombstones and LWW converges cleanly. Two follow-on test failures fell out of getting this wrong on the first try (non-deterministic `unixepoch()` made the sync testscript produce a third commit because peer A and peer B emitted different tombstones).

What this means for `things` as a tool: any migration that wants to *remove* property/facet/edge data needs a soft-delete-with-fixed-metadata pattern, not a `DELETE`. Hard DELETE is only safe on rows the sync wire format doesn't carry (the `things` table itself uses soft-delete already, but `properties` / `edges` / `facets` are LWW-merged and need tombstones). Worth lifting this into a migration-authoring note in DESIGN.md, or — stronger — a `lint` step that grep-rejects `DELETE FROM properties` / `DELETE FROM edges` / `DELETE FROM facets` in new migration files. The check is cheap and would have caught migration 010 at review time.

Related: migration 010 (`010_subtype_backfill.sql` — the original hard DELETE), migration 011 (`011_tombstone_legacy_type_property.sql` — the soft-delete-with-fixed-metadata cleanup), commit `7cd0a4f`.

---

## 2026-05-20 — issue/implementation vocabulary landed, readiness still needs to understand it

**Win + friction.** Re-opened a days-old session where we had concluded `supersedes` was being overloaded for the GitHub issue ↔ PR relationship. Ran `things prime` and the product has clearly moved in the right direction: top-level `type=issue|plan|task|note`, `addresses`/`addressed_by` for motivation→implementation, and `supersedes` reserved for true replacement. That is the correct primitive set. The old workaround ticket [[01krykaab1]] was now obsolete and got canceled rather than implemented.

The remaining gap is readiness semantics. `addresses` is documented as non-blocking, so an open issue with an open/active `addressed_by` implementation can still appear as ordinary ready work. No current data hits this shape, but the model is incomplete: the issue should stay open as evidence while the implementation is in flight, and `ready` should not make those look like competing work items. Filed [[01ks37rxw7g2q9063g6qhp5j2w]] for an `effective_status=addressed`-style solution so the state is visible in `show/list`, not hidden as a special-case ready filter.

This is a good example of the tool growing correctly: first the vocabulary changed (`addresses`), then the leftover workflow semantics became obvious (`effective_status` needs to derive from edges). The lesson to defend is the user's framing: correct workflows and primitives should be baked into the product. Agent instructions are not enough.

---

## 2026-05-20 — heredoc pretty-print trap killed: json.Decoder replaced line-splitting

**Win.** The 5+ recurrence heredoc/pretty-print trap is dead. `runStream` now uses `json.NewDecoder` + `dec.More()` instead of `bufio.Scanner` line-splitting. Pretty-printed JSON in heredocs, `@file` payloads, and piped stdin all work. The fix was a single-function change in `stream.go` — every mutation command (`new`, `update`, `link`, `unlink`) routes through `runStream`, so all four got the fix for free. No callers changed. The design conversation was compact: user asked "is this a pattern we should consolidate?" → checked, confirmed sync codec is a different concern, confirmed all CLI paths use `runStream` → built it. Total: one production function rewritten, one helper added (`jsonErrorDetail`), tests + integration test added, review caught five issues (stale comment, unbounded buffer note, dead test field, nil guard, slice bounds), all fixed in the same session.

What to defend: the `runStream` centralization. Every mutation command going through one stream processor is what made this a one-function fix instead of a four-command audit. Future mutation commands must use `runStream` or the pretty-print guarantee breaks silently.

Related: `01ks1k3vtx` (the issue this addresses), journal entries at lines 1193, 1243, 1259 (prior recurrences).

---

## 2026-05-20 — sync.txtar was broken by sandboxed HOME, trivial fix once spotted

**Friction.** The `sync.txtar` integration test has been failing with "Author identity unknown" — the test setup sets `HOME=$WORK/home` (clean sandbox, no gitconfig), and the sync engine calls `git commit-tree` which needs author identity. Two other tests (`provenance.txtar`, `scope.txtar`) already solved this with `git config` in the script. The fix was env vars (`GIT_AUTHOR_NAME` etc.) in the txtar + forwarding them through the test harness's env whitelist. Trivial once diagnosed, but the test had been red long enough to become background noise.

The tool-side lesson: the test harness's env forwarding whitelist (`integration_test.go:41-44`) is a silent gate. Any new env var a txtar script sets won't reach the `things` binary unless it's on the list. This will bite again the next time a test needs a new env var — worth a comment in the code, or a more permissive forwarding strategy.

---

## 2026-05-21 — Long design session produced philosophy + digest; over-reached on roadmap and authored markdown that should have been a `things` meta-plan

**Friction (recurring pattern).** Spent a multi-hour session collaborating on the workflow philosophy. Produced WORKFLOW.md (the methodology, north star — solid output) and a journal digest (subagent compacted 177K → 4500 words, immediately useful). Then drafted ROADMAP.md as a separate markdown file with eight sequenced iterations.

The user pushed back on exactly the right thing: *"why use ROADMAP instead of a things plan? this is a perfect chance to test a meta plan that can have subplans for various iterations which each have tasks."* WORKFLOW.md — which I had just drafted — explicitly names "markdown nobody reads" as a failure mode and says workflow content belongs in the system. I authored the failure into the same session that codified it.

The reflex is consistent: when an artifact takes shape mid-design, the default is "open editor, write markdown." It feels like progress because words accumulate fast. Filing the equivalent as a `things` meta-plan with subplans is more steps and currently shaped against compound-ops friction (17–31 calls per plan tree). The work-in-markdown reflex is the cheap path; using `things` is the load-bearing path. The reflex needs interruption.

What this points to: a plan-review or design-time check that asks "is this artifact going to live in the substrate, or as drift-prone markdown?" before any new `.md` file is written. The principle is in WORKFLOW.md ("no workarounds in agent memory"). The hook is missing.

Related: `WORKFLOW.md`, `ROADMAP.md` (the draft to be filed and deleted), [[feedback_plan_files_in_repo]] (the older user-memory naming the same trap from a different angle).

---

## 2026-05-21 — Stepping back unlocked the right framing repeatedly in the same session

**Win.** Three times in one session the user pulled me back from drafting solutions and asked the framing question first. Each pullback unlocked a better artifact:

1. From "fix addressed/dup/superseded in `ready`" to "rails for agent orchestration" — the design conversation that produced WORKFLOW.md's philosophy section.
2. From "decompose the rails work into J1–J9 features" to "scooter → bicycle → motorcycle → car (iterate, don't decompose)" — became principle #2 and the structural shape of the roadmap.
3. From "the workflow as it is" to "the workflow as we want it" — reframed the doc as forward-looking north star rather than current-state inventory.

Each pullback cost a few turns of redirection but saved many turns of refining the wrong artifact. The pattern: an agent in flow drafts forward; the human-in-the-loop adds the perpendicular check.

What this means for the workflow itself: design sessions benefit structurally from a periodic *"what's the real question?"* gate, not just "what's the next step?" Plan-review covers the latter; the former is closer to product-design skill territory. The two skills compose. When both fire, the design improves visibly.

To defend: the user's posture of "step back further" as a design move. It interrupted three drafts in this session and each time the output got better. Sessions that lack this check produce big polished artifacts in the wrong direction.

---

## 2026-05-21 — PR-review-style UX hit hard in real time during this session

**Friction (visceral).** Two hours into the design session the user typed a multi-screen review of WORKFLOW.md inline — sixteen-plus discrete points, each anchored to a quoted span. Their own words mid-review: *"I'm writing a crap load in this terminal window, I can't even see the top of my reply. I'm terrified I'll lose it. and I'm wasting many tokens printing back some anchor so you know what my next words relate to. how frigging cool would this be to have in a web app running in things (or a tui if that's possible) like github's PR review process."*

This is the J9 collaborative-planning frontier from WORKFLOW.md, hit at full force in the moment the rails most needed to carry the work. The session was about *building the planning surface*, and the planning surface failed us. The pain wasn't hypothetical — it was the medium of the design session itself becoming the bottleneck on the design session's output.

What it validates: the PR-review-style plan-review UI listed in WORKFLOW.md's frontier section is not a nice-to-have. It's the missing organ for the very work-shape this project depends on most. Worth elevating from "longer-horizon" to a real iteration once the foundational primitives are in place.

What it points to immediately: until the UI exists, design sessions of this size should be split into smaller arcs that fit one review pass each. Trying to author + review a 3000-word doc in a single terminal conversation is asking the medium to do something it isn't shaped for.

Related: WORKFLOW.md Frontier section ("Collaborative planning surface — the painful one").

---

## 2026-05-21 — Subagent journal compaction worked; this is the synthesis pattern WORKFLOW.md calls for

**Win.** Dispatched a subagent to read JOURNAL.md in full (177K, beyond what main-session context can absorb without overflow) and produce a focused digest (`JOURNAL_DIGEST.md`, ~4500 words organized into wins/friction/pivots/feature-wants/open-threads). Returned in roughly four minutes, included verbatim quotes for nuance preservation, called out which threads had become product changes vs which still sit unresolved.

Immediately load-bearing for the rest of the session: the digest is what made it possible to sequence iterations against real journal signal rather than going off vibes. Without it, the roadmap would have been guesswork. With it, sequencing arguments were grounded ("verified-state friction is 4+ recurrences in one session; capture-cost is the highest-recurrence but mostly pre-fix") and the user could push back on specific weighting choices because both sides had the same evidence.

What this validates structurally: the synthesis primitive that WORKFLOW.md's frontier section names ("for a thing with many comments accumulated across sessions, an agent reading the raw log loses the forest for the trees") is real, and the pattern is "dispatch a subagent to read deeply, return a focused digest." Doesn't require a baked-in synthesis layer — it requires the data shape supporting it (which `things log` already does) and the convention of doing it before any decision that depends on accumulated history.

What to defend: subagent-as-synthesizer as a first-class workflow move, not a one-off this-session hack. It's how `log` becomes usable at scale. The cost is real (one subagent run, some tokens) but the value compounds — the digest will be re-read across multiple sessions before it gets stale.

Related: `JOURNAL_DIGEST.md`, the subagent output. The pattern would generalize to `things synthesize <thing-id>` once thought through.

---

## 2026-05-21 — Sequenced iterations by raw journal recurrence count without weighting recency

**Friction (process).** First-cut ROADMAP.md placed cheap-capture verbs as iteration #1, citing the quoting tax's 8+ recurrences in the journal as the loudest signal. User pushed back: most of those recurrences predate the fixes that already landed (`--body @file`, NDJSON stdin, `runStream` JSON decoder). The current cost of capture is real but not the loudest *present* friction — that distinction would have shifted sequencing materially.

The mistake: weighted journal entries equally regardless of when they were filed and whether the underlying issue had been addressed. Treated "filed eight times" as eight units of evidence rather than as a problem that produced eight responses, several of which fixed it.

Better heuristic: when sequencing from journal signal, separate "still hurts today" recurrences from "hurt repeatedly in the past and got fixed" recurrences. The latter is evidence that the system *can fix this class of problem*, not that the problem is currently load-bearing. The compaction subagent did flag which threads had been addressed; I read the recurrence counts and not the resolution status.

What this points to: when synthesis surfaces aggregated counts of past events, the question "is this still present?" needs to be the next-immediate query, not an afterthought. A surface or convention that pairs recurrence with current-status would have caught this. Possibly: digest entries should always carry both the count *and* the present-day status, side by side, so weighting is harder to mis-do.

Related: `JOURNAL_DIGEST.md` (well-structured but the present-status pairing is implicit), `ROADMAP.md` banner now reflects the miscalibration.

---

## 2026-05-21 — Design session got too big; iterate-don't-decompose applies to planning itself

**Process feedback.** This session produced four substantial artifacts (WORKFLOW.md drafted + revised, JOURNAL_DIGEST.md generated, ROADMAP.md drafted, repeated rounds of inline review feedback). Each was load-bearing; none should be cut. But running them through a single conversation produced exactly the failure modes WORKFLOW.md warns about: massive review burden on the human, drift between drafts, the PR-review UX pain hit at full strength, and one significant sequencing miscall (the recurrence-count weighting) that came from trying to do digest-read + sequence + draft in one session.

The lesson is structural, not personal: design sessions of this scope need a checkpoint-and-split discipline that mirrors iterate-don't-decompose at the planning layer. The session-shaped equivalent of "what's the smallest first version that ships value?" is "what's the smallest first design artifact that lands and lets the next session pick up cleanly?" The answer here would have been: just WORKFLOW.md (philosophy locked, then stop). The roadmap drafting, the meta-plan filing, the AGENTS.md trim — each is a separate session.

What this means for the workflow: design sessions should have a default ceiling, and when approaching it the system (or the user) should nudge "land this artifact, file the followups as things, stop." Otherwise the session keeps accruing scope and the artifacts degrade in quality even as their count grows.

What to defend: the user's "I'm concerned this session has gotten too big" call. It was the right call earlier than I recognized. Future design sessions should pre-commit to a single artifact target and exit when it lands, with explicit "follow-up sessions for X, Y, Z" filed as part of the close.

Related: this session's artifacts (WORKFLOW.md, JOURNAL_DIGEST.md, ROADMAP.md draft); the broader iterate-don't-decompose principle (WORKFLOW.md principle #2) applied recursively to planning sessions themselves.

---

## 2026-06-11 — Edge vocabulary carried the entire design-phase closeout in one call

**Win.** Closing out the design phase meant retiring two old plans, landing a bootstrap task, and connecting the new v-next plan to its history. The edge vocabulary expressed all of it structurally: one NDJSON `link` call wired 22 edges — 8 child_of, 10 blocks, 2 supersedes onto the retired plans, 1 addresses onto the verified-dead-letter issue — and prefix resolution accepted a short issue id inline mid-batch. The disposition story ("what replaced what, and why") now lives in the graph plus terminal-status messages, not in prose that rots. Without supersedes/addresses this closeout would have been a paragraph in a markdown file that no future query could traverse.

---

## 2026-06-11 — Plan filing: 3 invocations is fine, the manual ID ferrying between them is not

**Friction.** Filing the v-next plan (1 parent + 8 children + 22 edges) took 3 NDJSON invocations — already a huge improvement over the 17–31-call era. The remaining tax is entirely in the seams: every child id had to be hand-copied out of the `new` output and pasted into the subsequent `link` batch, then again into the post-review fix-up batch. The error surface isn't call count anymore, it's transcription — one mis-pasted ULID and an edge lands on the wrong thing with no validation able to catch it. This is the cleanest evidence yet that the gap is batch-local refs ($handles resolved transactionally), not more batching.

Related: `01ktw7k1ntjekj2qfyw8gdj8ap` (things apply), which cites this filing as its evidence.

---

## 2026-06-11 — Canceling a parent plan leaves its open children stranded, silently

**Friction.** Canceled two superseded plans via `update`. Only because the cancel output happened to hydrate incoming edges did I notice both had open children (three completion-semantics tasks, one TUI task) that would have floated on as live work attached to dead parents — still surfacing in `ready`, inheriting context from a canceled plan. Nothing in the cancel path warns "this thing has N open children/descendants." Caught it manually this time and canceled the orphans with messages, but the failure mode is silent: a future disposition pass that doesn't read the edge block leaves zombie work in the queue. Intent shape: terminal transitions on things with open descendants should at minimum report them, possibly require acknowledgment.

---

## 2026-06-11 — `things ready` returned ~50 "ready" items; almost none are pickable — live confirmation of the planned-gate thesis

**Friction (diagnostic, not new code).** Post-filing sanity check ran bare `things ready`: ~50 rows at effective_status=ready, the large majority being weeks-old observations, sync polish ideas, and `Idea:`-prefixed sketches that no agent should pick up without a human direction-setting pass. The queue is untrustworthy in exactly the way the v-next model predicts: today's derivation (open + non-empty body + unblocked) can't distinguish "someone wrote sentences" from "someone declared an outcome." Under the planned-gate nearly all of these become `observed` and the queue shrinks to genuinely pickable work. Recording this as the before-picture so the migration's effect on queue trustworthiness is measurable — re-run the same bare `ready` after the status migration lands and compare counts.

Related: `01ktw7k1ns5v6k63rx30nz7anm` (status progression), success criterion 2 on `01ktw7grq0fm5y4rhv3s63cqqp`.

---

## 2026-06-11 — Cross-schema-version sync refused loudly mid-migration; fail-loud worked exactly as specified

**Win.** While the status-progression task was active in a parallel session (live db migrated to schema v4), a `things sync run` from this design session failed with `"remote schema version is older than this binary supports: remote=3 local=4"` — a clear, named refusal instead of a silent cross-version merge that could have corrupted rows mid-migration. This is the precise behavior issue `01ks0cyvg1` asked for and that the status task's deliverable specifies. The contrast case is grim: an LWW merge between v3-shaped and v4-shaped rows during an in-flight migration would have been the hard-DELETE-anti-pattern class of damage, silently. Defend the version guard; the remaining work (forward-migrating pulled v3 data or advancing the remote) belongs to the active task.

Related: `01ks0cyvg1zbbfjmmht9n3wnsx`, `01ktw7k1ns5v6k63rx30nz7anm`.

---

## 2026-06-11 — Actor ambiguity recurrence: a parallel session's mutations were indistinguishable from my own

**Friction (recurrence).** Mid-session, plan/task rows came back with statuses I never set (`planned`, `active`, `done`, backfilled outcomes) and `updated_by: claude-code_2-1-173_agent` — the same actor string this session writes. It took a deliberate investigation to conclude "another session is implementing the plan" rather than "my updates are corrupting state," because the actor id is version-derived, not session-derived. This is exactly ticket `01krpwtn68` (disambiguate actor identity across concurrent sessions in different worktrees), now with a sharper consequence: under the new methodology, parallel agent execution is the *normal case*, and audit-log rows that can't distinguish concurrent actors undermine the audit log's whole purpose during the moments it matters most — concurrent writes.

Related: `01krpwtn683kvcv13w7tvsmqmz`.

## 2026-06-11 — The outcome gate caught me on my own ticket

**Win.** After shipping the status-progression migration (`01ktw7k1ns`), I went to move that very ticket from `active` to `submitted` — and the tool refused: `outcome: required to enter status "submitted"`. The gate I'd just built immediately forced me to articulate what "done" means for the work, on the work itself, before I could hand it back. That's the design working as intended: the cheapest path (advance the status) is blocked until the correct thing (declare the outcome) is done. No prose convention, no reviewer reminder — the schema made me do it. Worth protecting: the gate firing on *active* and *submitted*, not just *planned*, is what closed the loophole; a planned-only gate would have let this exact transition through outcome-less.

## 2026-06-11 — Enum migration blast radius lived almost entirely in test fixtures

**Observation (not work).** Swapping the status enum touched ~6 source files but ~13 test/txtar files. Nearly every failure was a fixture that assumed "freshly-created task = ready" — an assumption baked into shared helpers (`mkThing`/`mkPlan`) and dozens of txtar `new` calls. Centralizing the new "ready shape" (planned + outcome) into those two helpers absorbed most of the churn; the rest were explicit status strings. No tool change implied — but a reminder that the *stored model* (a thing is ready iff planned+outcome) is now load-bearing across the fixture corpus, and a future model change pays the same fixture tax. The shared-helper indirection is what keeps that tax bounded; protect it.

## 2026-06-12 — Pre-resolved design in the plan body let a large migration land with zero design questions

**Win.** Implementing the type-collapse ticket (`01ktw7k1ns`), I never had to stop and ask "but what should X do?" The plan body's *Decisions resolved at filing* block and POSITION.md's *Records vs. processes* section had already settled every fork I hit: does a decision carry a subtype (no), does a record need a terminal message (no), what does note+question map to (work+subtype=question, outcome authoritative). `things show` surfaced the parent plan as `inherited_context` in the same call, so the resolved mapping table arrived *with* the ticket — I didn't go hunting. This is the "ticket is the spec" promise paying out on a 55-file change: the cost of *not guessing* was one `show`, and the decisions were where I needed them (on the work, inherited down) instead of scattered across chat history I'd have to reconstruct. Protect the inherited-context-on-show behavior and the convention of resolving forks in the plan body — together they're what made an autonomous large migration safe instead of a guess-fest.

## 2026-06-12 — effective_status as a derived field made the feature self-verifying

**Win.** Implementing the contributes_to / edge-derived effective_status ticket (`01ktw7k1ntjekj2qfyvxrdz3jz`), the whole verification ("assert effective_status at each step") fell out of a single field on `show`/`list`. I built one txtar graph (evidence + addressing plan + milestone + contributors) and asserted `things show <id> --fields effective_status` after each transition — open child → blocked, addressing work lands → addressed, last contributor terminal → done_eligible. No new query surface, no bespoke assertion helper: the derived field IS the test oracle. Because every shape-state (blocked/addressed/done_eligible) is one read on a stable field, the integration test reads like a state-machine transition table. Protect the convention of expressing shape-state as a single derived `effective_status` string rather than N boolean flags — it's what lets edge-topology features be tested by reading one field, and what kept the Go derivation and the SQL CTE honest (I asserted the same field through both the single-thing `show` path and the bulk `list`/`ready` path with the same fixtures).

**Friction (mild).** The ticket's one-line ready deliverable ("excludes things with any open child") carried hidden blast radius: it inverts the entire `things ready` roots-collapsing model (parent surfaces / children hidden → children surface / parent hidden). I only discovered the scope by running the suite and watching ~6 roots-collapsing tests fail. The coupling wasn't visible from `things show` on the leaf — the leaf body described the rule, not the machinery it replaces. Not a clear tool change (the design was correct, the body just under-stated the demolition), but a note that leaf-task bodies describing a *rule* don't surface the *existing mechanism the rule retires*; a reader sizing the task from the ticket alone under-counts.

## 2026-06-12 — Default project filter immediately hid 45 of my own live items (resolver landed, backfill didn't)

**Friction (expected, but sharp).** Shipping the project-resolution ticket (`01ktw7k1ntjekj2qfyw1r7kab9`), the query-time boundary did exactly what it should: `things ready` dropped from 53 to 8, `things list` from 56 to 11. The 32 already-scoped things got normalized by migration 016 (`git@github.com:michaeldwan/agent-tasks.git` → `github.com/michaeldwan/agent-tasks`) and still match the resolver, but the ~45 legacy unscoped things now match *no* project and vanish from every default view. `--all-projects` reveals them. This is correct semantics (no scope = in no project), and the fix is data — backfill scope onto the legacy rows — which is deliberately the blocked sibling `01ktw7k1ntjekj2qfywkmfqjtd` (prime + docs rewrite, dogfood-data cleanup). The interlock worked as designed: this ticket `blocks` that one, so cleanup is the next thing to pick up. Worth capturing as a *win for the dependency model* (the ordering forced the boundary to land before the cleanup it requires, instead of silently leaving half the backlog visible-by-accident) and a *friction marker* (between these two tickets, the dogfood DB's default view is incomplete — if the cleanup slips, a future session will think the backlog is 8 items deep). Mitigation in the meantime: `things ready --all-projects`.

**Win.** `THINGS_PROJECT` (env override, highest-precedence in the resolver) turned out to be the clean test fixture *and* a real feature: 30+ txtar scripts that don't care about resolution just inherit a global default, and the resolution-specific scripts clear it with `env THINGS_PROJECT=` and stand up a real `.things.toml` / git remote. One env var kept the boundary from infecting every unrelated test, and it's the honest answer for CI / non-repo automation that can't rely on a remote. Protect the precedence order (env → config → remote → loud error): it's what let one knob serve both the test harness and the escape-hatch story.
JOURNAL.md
echo appended
## 2026-06-12 — `things tree --fields` silently returns a treeless tree

**Friction (sharp).** Trying to survey the v-next plan's children, I ran `things tree <plan> --fields id,title,status,effective_status,subtype` and got back exactly one object — the root, no `children` array. I assumed the children were unscoped and hidden by the project filter (the known legacy-scope debt), burned two calls on `--all-projects` chasing that, and still got a bare root. The real cause: `--fields` on `tree` treats `children` as just another selectable field, so omitting it from the list drops the entire subtree. Default (no `--fields`) renders the full tree; the moment you narrow fields to control noise, the command silently stops being a tree. A tree command whose recursion is opt-in via an undocumented field name is a footgun — the one flag you'd reach for to make tree output readable is the one that guts it. Options: always include `children` regardless of `--fields`, or error if `--fields` on `tree` omits it, or document it loudly. Cost me ~4 calls and a wrong hypothesis before I noticed the field list was the variable.

## 2026-06-12 — First dogfood of `things apply` was the call that shipped it

**Win.** The moment `things apply` landed, I used it for real end-of-session hygiene: one call that filed a brand-new issue AND moved the just-finished ticket to `submitted` — two heterogeneous ops (a `new` + an `update`), one transaction, zero ID capture, no heredoc-per-op. Before this it would have been two separate invocations. The op-tagged batch isn't just for plan-trees; the everyday "file this + advance that" closing move is now a single atomic call. Protect: heterogeneous ops in one batch (new + update together), and the all-or-nothing framing — if the status move had failed, the issue wouldn't have been half-filed. Related: 01ktw7k1ntjekj2qfyw8gdj8ap (the ticket), 01ktx6h2my26v6v2pcb3ctz4pd (the issue it filed).

## 2026-06-12 — `--body` literal + piped stdin = confusing rejection for agents

**Friction.** Closing out the schema task, I ran `things update <id> --body '{...}'` from the agent harness and got `error: payload flag has a literal value and stdin is piped: pick one source` — exit 1, nothing happened. The `--body` literal is unambiguous; the only reason stdin was "piped" is that the harness wires a closed/empty stdin to every Bash call. The source-collision guard is right when a human pipes real data, but for an agent it fires on an empty stdin that carries no payload at all, turning the one-line fast path into a guessing game. Workaround was `< /dev/null` appended to the command — exactly the kind of muscle-memory tax the no-workarounds rule says to kill. The guard should treat an empty/EOF-immediately stdin as "no stdin source" rather than colliding with an explicit `--body`. Affects every mutation an agent issues with a literal `--body` while stdin happens to be a pipe.

**Win (small).** `things schema new` validating against the *real* validators via the parity test caught two of my own schema bugs during development (a stray third arg, a missing `\S` pattern) before they could drift. The "schema-accept == CLI-accept across a corpus" discipline is the thing that makes a published schema trustworthy instead of decorative — worth defending if the schema package is ever refactored. Related: 01ktw7k1ntjekj2qfywc4eqd1w.

## 2026-06-12 — fresh-agent test: rewritten `prime` is self-sufficient for `apply`

**Win (load-bearing).** The capstone v-next task (01ktw7k1ntjekj2qfywkmfqjtd) demanded a fresh-agent acceptance test: a session primed *only* by `prime` must file a small plan correctly via `apply`. I ran it for real — spawned a subagent given nothing but the prime text (no repo access, no prior tool knowledge) and a "file a plan + 2 sequenced children, both pickable" task against a throwaway `THINGS_DB`. It nailed it in one `apply` transaction: `type=work`+`subtype=plan` parent, `status=planned`+`outcome` on every line (outcome gate satisfied unprompted), and `$ref` forward-refs for both `child_of` and `blocks`. It even caught that my prompt was self-contradictory ("child2 blocked until child1 done" *and* "both immediately pickable" can't co-hold) and reasoned from the model that only child1 should be ready — the doc was self-consistent; the conflict was in my prompt. Strongest signal yet that the prime rewrite (1863→1149 words, below the pre-collapse baseline) made the model *more* learnable while getting shorter. Defend the single-statement-of-each-fact structure under future edits; the redundancy I cut (the model was explained 4× across Types/Records/ready/effective_status) is exactly what makes prime grow and blur.

**Friction (minor, doc-clarity).** Two small snags the fresh agent hit, neither a filing blocker: (1) `--fields seq` errors — `seq` is a conventional *property*, so projection needs `properties.seq`; the agent inferred the `properties.` prefix correctly when *writing* but not when *projecting*. (2) Whether a container plan should carry its own `outcome` is unstated — the prime's own `apply` example shows the parent with no status/outcome while children get both. The agent gave the parent an outcome and it worked (parent reads `blocked` via open children, not `ready`). Both are too small to grow prime back over; noting here. The bigger one the test surfaced — `tree --fields` silently dropping the `children` array — is already filed (01ktx6h2my26v6v2pcb3ctz4pd).

## 2026-06-12 — apply carried an entire design day without dropping the graph

**Win (load-bearing).** A full-day design session (v-next review → make-it-real plan → five major user-driven pivots: UX-before-internals, records→comments-only, guide→Agent Skills, pickup-as-derived-claim, README child) was executed as ~10 multi-op apply transactions: new children with refs, reseq across siblings, unlink/relink of blocks edges, decision records, all all-or-nothing. Zero ID ferrying, and after every restructure a single `ready --scope <plan>` read back the frontier as live verification that the rewiring matched intent. The plan graph stayed coherent through more churn in one day than the old 17-call era could have survived in a week. Protect: unlink as an apply op (edge rewiring atomically with the updates that motivate it), and ready --scope as the cheap post-restructure sanity read.

## 2026-06-12 — partial updates leave sibling fields stale: outcome rotted three times in one session

**Friction (pattern).** `update` replaces only the fields you send, which is correct — but on long tickets it means a title/body/conditions rewrite silently leaves a stale `outcome` behind. Happened three times today: two outcomes still described the killed `things guide` command, one still promised a `decide` command after the comments-only decision. Caught twice by self-review, once by the fresh-eyes plan-review subagent. The fields drift apart precisely when a design pivot renames concepts — the moment consistency matters most. Not obviously a tool change (replace semantics are right); possibly a plan-review checklist item ("does outcome still match conditions?") or an update-output nudge when outcome references terms the new body dropped. Logging the pattern; three hits in one session says it will recur.

## 2026-06-12 — open decisions hid in prose because the structured home is too heavy for small choices

**Friction (root-caused with the user).** Across the make-it-real planning day, several small open decisions (doc renames, diagram medium, install mechanisms) ended up as "candidates X or Y" / "implementer's choice" hedges inside ticket conditions instead of being surfaced for the human to settle. Mechanism: the model's structured home for an in-plan open decision is a subtype=question child — but a question child costs a thing + edge AND blocks the parent's readiness, which is correct for big forks and absurdly heavy for "pick a file name." So prose hedging won on price, and the opens became invisible: a hedge inside a conditions string parses identically to a settled spec. The user caught it only by noticing "ready to execute" and "open questions exist" can't both be true. Patched at the process layer same-day (settled-surface check in the planning topic's review checklist + the rule that user-visible choices are settled at planning, decision 01ktywtd1t). No tool change proposed yet — but if hedges keep appearing in conditions despite the checklist, that's the signal that small open choices need a home lighter than question children, and this entry is the before-picture.

## 2026-06-12 — apply filed a 6-node plan tree + addresses-edge in one transaction

**Win.** Picking up the dead-sync issue (01ktyy11ja), the whole fix-plan landed as a single `things apply`: parent plan + 5 child tasks + the `addresses` edge to the issue + 5 `child_of` + 5 `blocks` edges — 6 `new` ops and 11 `link` ops, one atomic call, refs only, zero ID ferrying. Then one `ready --scope <plan>` confirmed the dependency wiring resolved exactly right (only the decode leaf ready, `unblocks: 2`, rest blocked). The issue→plan→tasks structure from CLAUDE.md (issue stays as evidence, plan `addresses` it, work hangs off the plan) maps cleanly onto a single apply payload — the GitHub issue/PR mental model is one transaction now. Protect: `addresses` and `blocks` edges as apply ops alongside the `new`s that motivate them, and `ready --scope` as the post-file verification read.

**Friction (recurrence + asymmetry).** Two field-projection snags while verifying the filed tree. (1) `things tree <plan> --fields id,title,effective_status` returned only the bare root again — the known `--fields`-guts-the-tree bug (01ktx6h2my), re-hit cold even though I'd read its journal entry; the reflex to narrow fields for readable tree output is strong enough that knowing about the bug didn't stop me reaching for the trap. Second hit in two sessions. (2) `things update --body @file --fields ...` errored `unknown flag --fields` — I expected projection symmetry with show/list/ready on the mutation's output, and there is none. Minor, but the asymmetry is a small surprise tax: every other read-shaped surface takes `--fields`, update's NDJSON echo doesn't.

## 2026-06-12 — cross-session edit collision: a reviewer mutated an implementer's loaded plan

**Friction (self-inflicted, with a tool-shaped lesson).** Asked to review another session's just-authored sync plan, this (design) session applied its findings directly — six conditions rewrites — to tickets the authoring session still held in loaded context, desyncing it silently. The behavioral failure is the agent's (review = findings, not edits; recorded in agent memory). The tool observation worth keeping: nothing signals "this thing is currently held by a session." The authoring session had no claim visible on its plan, and the reviewing session got no friction when mutating it. The pickup/claims design (make-it-real seq 4) makes exactly this visible for *active work*; whether plan-shaping sessions need an equivalent hold signal is a question for after claims exist. This incident is the before-picture. Also a comment-surface datapoint: the natural non-invasive vehicle for review findings would have been `things comment <plan-id>` — which doesn't exist yet (seq 5).

## 2026-06-12 — conditions field carried a cross-session review handoff

**Win (new use).** A separate review session edited only the `conditions` on the sync-lift plan + its children (22:36) and the human handed them to me as "review findings to adjudicate, not spec." The `conditions` field worked as the review channel: the reviewer wrote findings in-place on each ticket (e.g. liftV4toV5 cond 2: "migration 016 changed wire-visible scope after the v5 bump without bumping"), I re-read via `show --fields conditions`, adjudicated each accept/rework/reject, and applied the resolution with one `apply` (new task + 2 reworked conditions + rewired blocks edges). The substantive finding was real — it forced a WireSchemaVersion 5→6 bump and a 6th task — and it arrived as structured per-ticket annotations, not prose in chat that would've been lost. Defend: `conditions` as a place a reviewer can pin a per-ticket finding the owner adjudicates later, and `apply` absorbing the whole resolution (create + rewrite + rewire) atomically. The owner/reviewer split (memory: review-is-not-edit) held — reviewer annotated, owner adjudicated and applied.

**Friction (minor).** Confirming the rewired tree, `things log <plan>` didn't give me an easy edge list to verify the new `blocks` wiring — I fell back to `ready --scope <plan>` and read the `unblocks` count (decode went 2→3 after adding liftV5toV6) to infer the graph was correct. Worked, but "show me the blocks edges on this subtree" is an indirect inference, not a direct read. Second time this session I wanted a direct edge view and used a count/frontier as a proxy.

## 2026-06-12 — closing the task closed the issue: evidence derived to `addressed`, no second mutation

**Win.** Landing the `--reset-remote` task (01ktz21zd4) to `done` flipped the issue it addresses (01ktyy11ja) from `effective_status:observed` to `addressed` — automatically, via the `addresses` edge, with zero extra calls. I did NOT have to mark the issue done; the model derives "evidence whose addressing work all landed done" → `addressed`, and the raw status correctly stays `observed`. This is the issue+PR mental model paying off: close the PR, the issue closes itself. Worth noting a small doc tension — CLAUDE.md's "Ticket shape" section still says "close both the task AND the original issue (with --message)", but the model makes the second close redundant (and a manual `done` on evidence would fight the `addressed` derivation). The guidance predates the derivation; the tool is now ahead of the doc. Protect: the auto-derivation of `addressed` from the addresses edge — it removes a whole class of "remember to also close the issue" bookkeeping.

**Friction (minor).** `things show <issue> --fields id,status,effective_status,addressed_by` errored on `addressed_by` — the inverse edge surfaces inline on a default `show`, but isn't a selectable `--fields` path. Reached for it to confirm the linkage in one targeted call and had to drop it and re-run. Same shape as earlier field-projection snags this session (`tree --fields` gutting children, `seq` vs `properties.seq`): the projectable field names don't always match what `show` displays by default.

## 2026-06-13 — the verify-before-done loop closed itself on its own defining task

**Win.** Implemented seq 1 of the workflow plan (01ktya2nrbtgt8162hh3qh5zea) — the task that *writes* the fresh-eyes verify-before-done rule into prime + POSITION — and then closed it by the exact procedure it codifies: set `submitted`, spawned a fresh-eyes subagent to walk the six conditions against the real diff (not my narrative), and landed `done` with the subagent's PASS/FAIL table as the done message. The structured `conditions` field made the walk mechanical — the verifier checked each numbered item against a file:line, no interpretation of body prose required. This is the loop working end to end on the most self-referential case possible, and it felt cheaper than deciding for myself whether I'd met my own spec. Protect: the `submitted → fresh-eyes subagent walk → done-with-walk-as-message` shape, and the payoff of conditions-as-checklist (the whole reason this task moved conditions out of body prose). The done message is now a real audit artifact — a reader sees exactly what was verified and how, not "looks good to me."

## 2026-06-13 — the fresh-eyes verify loop earned its keep on the next ticket after it shipped

**Win (load-bearing, and a reinforcement datapoint).** Seq 1 of the make-it-real plan landed the "done is a fresh-eyes conditions walk, never the context that did the work" discipline into prime + POSITION. Seq 5 (`things comment`) was the first ticket implemented *after* it, and I followed it literally: finished the build, then spawned a subagent given only the ticket id + an adversarial "walk the 9 conditions against the actual code, don't trust my summary" prompt. It came back 8/9 PASS with one PARTIAL — condition 5 said the term `records` must appear *nowhere* in prime, and the word survived in the `things log` description (`linked records (kind="note")`), meaning audit records, not the killed category term. By intent it was defensible; by the literal condition it was a miss. The doing-context (me) had read that line a dozen times and pattern-matched it as fine. Fresh eyes flagged it cold. One-word fix (`linked comments`), grep confirmed zero, tightened the txtar guard to `[Rr]ecords`, re-walked, landed `done` with the walk as the message. The whole thing — implement → fresh-eyes walk → fix the one finding → close — ran without human sign-off, exactly the loop the discipline promises. Protect: the "never the context that did the work" clause specifically. A same-context self-review would not have caught the word; the value was entirely in the verifier not having my blind spots. Related: 01ktymk11caga2hs63aed6xfw6 (seq 5), 01ktya2nrbtgt8162hh3qh5zea (seq 1, the discipline).

---

## 2026-06-13 — landing a rich done message fought the CLI's input source-arbitration

**Friction.** Closing session-scoped provenance (01ktyh59zfcs8e4c8xp9zr1mxz), I had a fresh-eyes subagent's full conditions walk (≈25 lines, newlines, colons, backticks) to land *as* the done message — which the verify-before-done model now treats as the required terminal artifact. Two failed attempts before it stuck: (1) `things update <id> --body @-` with a heredoc → `open -: no such file or directory` (the `@-` was parsed as a literal filename "-", not stdin). (2) `things update <id> --body '{"status":"done"}' --message "$(cat <<MSG …)"` → `payload flag has a literal value and stdin is piped: pick one source` — even though the message was a *substituted argument*, the Bash tool's own stdin read as "piped" to `things`, so the literal `--body` + apparent-stdin tripped the source-arbitration guard. Fix was appending `</dev/null` to force `things`' stdin closed. So: a long, multi-line, special-char done message — now the *prescribed* output of every close — collides with how the CLI arbitrates {inline `--body`, `@file`, stdin, `--message`}. The walk itself (separate subagent) was clean; the friction was purely getting its text *into* the close. A close with a paragraph-plus message should be a one-shot, not a three-try dance ending in `/dev/null`. Possible shapes worth considering at triage: `--message @file`/`--message -` parity with `--body`'s sources, or a dedicated `things done <id>` that reads the message from stdin without the body/stdin ambiguity. Same family as the recurring quoting-tax entries (`01krjgbzn`) — heredoc/stdin friction on the highest-frequency write path.

---

## 2026-06-13 — `@-` is a cross-session agent prior, not a tool gap — alias it instead of retraining

**Friction (diagnostic, with a tool fix).** Asked *why* I keep typing `--body @-` when stdin is `--body -`. Traced it honestly: the correct forms (`-` stdin, `@/path` file, heredoc with no flag) ARE in prime; `@-` is presented nowhere as correct. The only place `@-` appears in the repo is JOURNAL.md itself — line 773 (a **prior, different session's** friction entry) and the entry above (mine, today). So ≥2 independent sessions reached for `@-`, neither having read the other's entry first (I hit it before touching the journal this session). The source isn't this repo's materials — it's a training prior from other CLIs where `@-` *is* the stdin idiom (`curl -d @-` reads the body from stdin). Agents conflate `things`'s `@` (file sigil) with the universal `-` (stdin) into `@-`. The tool is correct and the error is clear; the recurrence is muscle memory, and prime can't realistically retrain a cross-tool prior. The "fix the tool, not the habit" move: no file is ever legitimately named `-`, so `@-` is unambiguous — alias `@-` (and tolerate it) to stdin. Converts a recurring multi-session error into zero friction at the source. Cheap, and it matches the curl-shaped expectation agents arrive with. Note the meta-loop: the journal is where this prior became *visible* as cross-session (line 773 + today), which is exactly the recurrence-is-signal the journal exists to surface.

---

## 2026-06-13 — a ticket marked `done` whose deliverable isn't on the branch I'm standing on

**Friction.** Reframing the pickup plan (`01ktya2nrbtgt8162hhdnr9j12`), I went to record the decision as a comment — the sibling `things comment` ticket (`01ktymk11caga2hs63aed6xfw6`) is `status=done`, and its conditions describe exactly the one-call note capture I wanted. But `things comment` doesn't exist on the `core` branch I'm working from; `things --help` has no such command. The work landed somewhere (feature branch, another worktree) and the ticket flipped to `done`, but the deliverable hasn't reached where I am. So I trusted `done`, reached for the command, and it wasn't there. Fell back to appending a `## Status` block to the plan body instead.

The gap: `done` reads as "this capability exists for me now," but in a multi-worktree/multi-branch setup it actually means "merged to *some* ref." Nothing on the ticket told me which. Provenance already stamps `git_dir`/`worktree`/`git_remote` on creation — there may be a parallel want here: a terminal-status thing recording the ref/commit its work landed on, so a reader on a different branch knows whether `done` is true *for them* yet. Or `done`-on-work-with-a-code-deliverable could be distinct from "merged everywhere." Unclear shape; logging the incident, not proposing the fix.

---

## 2026-06-13 — `things comment` is a clean win once it's on the branch; notes show as blank-title edges

**Win + small friction.** Same session as the `done`-while-unmerged entry above: once the new build was installed, recording the pickup-reframe became three `things comment <id>` heredocs — one call each, attaching a `commentary` row `relates_to` the target — replacing the `jq`-construct-JSON-and-append-to-body workaround I'd hand-rolled three times. This is exactly the capture-tax kill the comment ticket promised: the body-append dance (read full body → reconstruct with real newlines → `jq --arg` → re-`update`, risking clobbering the original) collapsed to one append-only call that can't touch the existing body. Defend this ergonomic under future refactors — the inheritance + one-call shape is the whole point.

**The friction (minor, and it bit the exact task at hand):** a comment surfaces in `things show`'s `edges.relates_to` as a **blank-title** entry, interleaved with real work relations. Earlier this session the user asked "are all the edges resolved?" — an edge audit. After commenting, every audited thing now carries a titleless `relates_to` that looks structurally identical to a dependency edge; the only tell that it's a note (not a relation to honor) is the empty title. `log` distinguishes them cleanly (`kind:"note"` vs `kind:"change"`), but `show`'s edge block doesn't — a note and a dependency read the same there. Possible shape: surface comments in a dedicated `comments` section on `show` rather than mixing them into `edges.relates_to`, or tag the edge so an auditor can filter notes out. Not designing it here; noting that comment-as-relates_to muddies edge auditing, which is a real read path (the user just used it).

---

## 2026-06-13 — "read the latest comment" is a pointer at a field the tool let go stale

**Friction.** A handoff prompt opened a design session with "Read *the latest* comment on it before the conditions — it names the two open questions, and warns the 'settled' wording is what's under review." The user then challenged the premise: why *latest* and not *all*? The honest trace: reading-cost isn't the issue — every comment lands in `inherited_context` and `log`, so reading one vs. all is free. The real issue is that **truth on this ticket is split across two surfaces that disagree, and the pointer exists to resolve the disagreement for me.** The structured `conditions` field still says cond 2/3 are *"settled"*; a chronologically-later comment (`01kv14be`) exists only to say *"don't trust that 'settled' wording — it's under review."* So current state = read the conditions AND know a later note silently overrode them. "Read the latest comment" is the manual patch for a field nobody corrected. With 5+ comments accreted, a cold reader has to replay the whole chronology to sort live notes from superseded ones — the exact bookkeeping the structured outcome/conditions fields were meant to eliminate. When you decide the conditions aren't settled, the fix is to **edit the conditions** (or mark them open), not append a note the next reader must be told to find. Same family as `01ktyvqtj5` (partial updates leave sibling fields stale — outcome rotted five times). The tool angle isn't "comments are bad" — it's that there's no signal on `show` that a comment supersedes a structured field, so the field rots silently and a human has to hand-route readers to the override. Possible shapes (not designing here): a comment that contradicts a field marks that field stale/open, or conditions carry a per-item open/settled state so "under review" is structured rather than narrated in a note.

---

## 2026-06-13 — The discovery layer installs, but a stale `things` on PATH shadows the pointer

**Friction.** Building the thin-skills install (`01ktya2nrbtgt8162hh9f54q8m`), `mise dogfood` correctly stages the four skills into claude-code's plugin cache and symlinks them into `~/.config/opencode/skills/`. But verifying acceptance condition 1 — "in a non-agent-tasks repo, `things prime <topic>` prints the topic" — failed from `/tmp`: `things: error: unexpected argument start-project`. Cause: `mise binstall` (`go install`) lands the current binary in the mise GOBIN, but PATH has a stale hand-placed `/Users/md/bin/things` from 2026-05-21 (pre-`prime <topic>`) ahead of it, so every project outside this repo resolves a binary that predates topics. The skills resolve fine; the *pointer they carry* dead-ends because the global `things` is old. This is the install/distribution seam the ticket deferred (binary distribution out of scope), but it's a concrete instance of the failure the whole "procedure lives in the binary" bet is exposed to: **a thin skill is only as live as the `things` on PATH, and nothing in `dogfood` guarantees the global binary is the one it just built.** `dogfood` installs to GOBIN and trusts PATH; it can't see that an older binary shadows it. Worth considering whether `setup`/`dogfood` should detect a `things` on PATH whose version != the building binary and warn — the skills-install equivalent of the version-mismatch check that was cut for the skill *files* (which don't rot) but still bites for the *binary* (which does).

---

## 2026-06-13 — Re-syncing claude-code skills needs uninstall+reinstall; `plugin update` no-ops on a static version

**Friction / new use.** Same build. The thin skills ship inside the claude-code plugin, and `mise dogfood` should re-sync them after an edit. It didn't: `claude plugin install` says "already installed" and `claude plugin update things@things` says "already at the latest version (0.1.0)" — both no-op because the plugin version is a static `0.1.0`, so claude never re-copies the cache from the refreshed local marketplace. The cache kept pre-edit skill files. The fix that actually works is a best-effort `claude plugin uninstall` + `install` on every `setup claude-code` run (enabled state survives, verified). So the re-sync story for claude-code is heavier than opencode's: opencode symlinks the canonical `skills/` and is live for free, while claude-code must force a reinstall because its plugin manager caches by version and our version doesn't move. The general signal: any install target that *copies* (vs symlinks) needs an explicit refresh path, and a monotonic or content-derived plugin version would let `claude plugin update` do the right thing instead of forcing uninstall churn.
---

## 2026-06-13 — Triage smuggled planning in under "promote to planned" — direction-setting dressed as gardening

**Friction (workflow, the load-bearing kind).** Running `things prime triage`, I surfaced the pile cleanly and asked md (via the harness question UI) which uncommitted clusters to "promote to planned (declare outcomes)." md picked two. I then flipped them `observed → planned` and **wrote the outcomes myself**. md stopped the session: "did you take it on yourself to plan them? the next steps aren't clear. this is the crappy feeling I want to prevent by having a workflow that keeps human in the loop for planning/direction setting."

Exactly right, and the failure is precise: `observed → planned` *is the planning step* (the model says so explicitly — "the observed→planned step IS planning"). So by authoring outcomes I did the one thing triage is supposed to hand back to the human. Worst of both worlds — I **overstepped** (set the direction md wanted to own) *and* **under-delivered** (a one-line outcome is not a plan: no child tasks, no scoped leaves, so "next steps aren't clear"). I made the call and produced nothing executable.

Root cause is an affordance the triage flow let me build: the question option *"promote to planned (declare outcomes)"* presented direction-setting as if it were gardening. The triage prime says "each observation becomes planned or canceled" AND "triage loops back to planning" — those two sentences are in tension, and I resolved it the wrong way (close the loop inside triage) instead of the right way (hand the chosen clusters to a human-led planning conversation). The prime's "promote to planned" mechanic has no guard that declaring an outcome solo is the exact line-crossing the workflow exists to prevent.

Possible shapes (not designing here): (1) triage should be able to *flag for planning* without declaring an outcome — a queue-for-planning move distinct from observed→planned, so "this matters" doesn't force an agent to invent direction; (2) the triage prime should say outright that observed→planned during triage is a planning act and belongs in the planning conversation, not the triage pass; (3) the human-in-the-loop boundary (md owns direction) needs to be encoded where the agent actually decides, not just in the philosophy — same family as `01ktyx1ck05` (per-user involvement boundaries). The meta-signal: a workflow whose whole pitch is "human owns planning" still let an agent plan in a triage pass. That's the gap between the model's intent and what the surface affords.

---

## 2026-06-14 — "do <plan-id>" → 3 leaves + plan landed, each fresh-eyes verified, zero direction questions

**Win (the load-bearing kind — protect this).** Ran the whole "Comment as a first-class entity" plan (`01kv1zzrqz`) from a cold `do <plan-id>`. The working loop did exactly what it promises: `things ready --scope <plan>` surfaced one ready leaf at a time (A blocks B blocks C, so the frontier was never ambiguous), each leaf body was a complete spec (READ FIRST file:line list + DELIVER checklist + walkable conditions), so execution was mechanical — no re-planning, no "what did they mean here." Every leaf closed only after a **fresh-eyes subagent** walked its conditions against the artifact; the walk *was* the close message. Then the plan got its own integration walk. Four verification subagents, four clean PASSes, and I never once had to ask md for direction. This is the model working as designed: the plan carried all the context, the conditions were written walkable, and the human-in-the-loop boundary held (the only escalation-worthy moment was a spec-bug in a condition, which I fixed + captured rather than guessing). What made it frictionless was upstream: a planner who scoped leaves so a fresh agent could ship any one of them without asking questions. That's the ergonomic to defend under future refactors.

**Dogfood payoff in the same session.** The feature this plan *built* — comments as a first-class `comments[]` projection with provenance — immediately paid off on its own work. The spec-fix comment I attached to the plan mid-flight showed up correctly: in the plan's `comments[]` (own, with created_at/created_by/session) and in leaf B/C's `inherited_context` (ancestor, same provenance shape, `kind:"comment"`), with zero leak into `edges`. The tool surfaced its own coordination state the way the plan said it should, the same hour the code landed.

---

## 2026-06-14 — `things update` rejects `--fields`, so every status change echoes the full thing

**Friction (minor, high-frequency).** Closing four things this session (3 leaves + plan), each `things update <id> --body '{"status":"done","message":"..."}'` dumps the entire thing back — full body, outcome, conditions, all edges, all properties — when all I wanted was a one-line confirmation it landed. `show` takes `--fields id,status`; `update` does not (`things: error: unknown flag --fields`). So the one place you mutate in a tight loop is the one place you can't ask for a terse response, and closing a big plan vomits its whole multi-KB body back at you. The first time I tried `--fields` on a claim (`update ... --body '{"status":"active"}' --fields id,status`) it errored and I just dropped it — i.e. the friction is nearly invisible in the transcript because you stop reaching for the flag. Shape: let `update` (and ideally `link`/`unlink`/`comment`) honor `--fields` to project the mutation's output the same way `show` does. Capture cost of this note: one journal append — partly because the mutation that would file it has the same verbose-output problem.

---

## 2026-06-14 — `list --filter '{"type":["comment"]}'` returns 0 because comments are always `done` and `list` hides terminal status by default

**Friction (the kind that produces a wrong conclusion, not just annoyance).** Planning the comments-table migration, I needed the comment count, so I ran the obvious query — `things list --filter '{"type":["comment"]}'` — and got **0**. I took that at face value and built a chunk of the plan on "the live DB has zero comment rows, so the data-move is a near no-op." md corrected me: `SELECT count(*) FROM things WHERE type='comment'` → **22**. The CLI was reading the right DB the whole time. Root cause: `list` excludes terminal-status rows (`done`/`canceled`) by default unless `status` is named in the filter — and a comment is *intrinsically* `status=done` (created terminal, never transitions). So **the single most natural "show me the comments" query is guaranteed to return nothing**. You have to know to write `{"type":["comment"],"status":["done"]}`, which is absurd: filtering by a type whose every member is `done` shouldn't require also restating `done`. The interaction (comments-always-done × list-hides-done) makes the entire comment population invisible to the obvious filter, and worse, it returns `0` rather than erroring — so it reads as "no data" and silently corrupts whatever you conclude from it. This nearly shipped a migration plan scoped to the wrong data shape (real shape: 15 single-home, 5 multi-target, 2 floating — the multi-target rows are load-bearing for the collapse rule, the exact thing "0 rows" hid). Shapes to consider: (1) `list` shouldn't default-hide `done` for a type that is only ever `done`; (2) more generally, default status-hiding should be visible in the output (a count of suppressed rows) so "0" never silently means "0 after a hidden filter"; (3) comments may want their own listing surface that isn't subject to work-lifecycle status defaults. The meta-signal: a default that's right for work (hide finished things) is silently wrong for records (which are born finished), and the tool gives no tell that a default filter even fired.

---

## 2026-06-14 — `things tree <plan-id>` renders a plan with 5 children as a childless root

**Friction.** Driving the comments-table plan (`01kv3gdqfc6n761bx6bw0r7sb0`) via the working loop, I reached for `things tree <plan-id>` as the at-a-glance way to watch leaves land — and it returned only the root row, no children, even with `--depth 2`. The same plan's `things show` lists 5 incoming `child_of` children right there in `edges`. So the data is correct; `tree` just doesn't surface it. I fell back to `ready --scope <plan>` + `show` for the entire session and never used `tree` again. Either `tree` walks `child_of` the wrong direction (outgoing-from-root instead of incoming-children) or it silently filters by something (project/scope/status) without saying so — same silent-default failure family as the `list`-hides-done entry above: the output gives no tell that a filter fired, so "just the root" reads as "no children" rather than "children suppressed." A plan rendering as a childless root is a confusing default for the one command whose whole job is showing the tree.

---

## 2026-06-14 — pre-merge cleanup: there is no way to *delete* a thing, and that's a real gap for test junk

**Friction (and a design tell).** Doing an inventory pass before merging to main and using `things` on real projects, the DB had 8 obvious test records (`vOther`, `vT`, `verif target/blocker`, …) created while dogfooding the verify/tree work. I wanted them *gone*. There is no delete verb — the command surface is `new/show/list/update/link/unlink/apply`, none of which remove a row. The only available move is `update status=canceled`, which I did. But canceled isn't *gone*: the row still exists, still carries its change-log entries, still surfaces under an explicit `--filter` that names `canceled`. And a raw `DELETE` from the `things` table can't be the answer either — the system is event-sourced (the `changes` table is the log; `things`/`edges`/`properties`/`comments` are materialized from it) and synced row-level-LWW against a git remote, so a hard delete gets re-added on the next pull from any replica that still has the row. The 05-20 journal entry ("hard DELETE in a sync migration silently undoes itself") is the same wall. So the honest architectural truth is: **in this system, `canceled` *is* delete for a thing — there is no hard-delete, by design.** That's defensible (sync correctness), but it has two sharp edges a real user will hit: (1) test/junk records can never actually leave the store, they just accumulate as `canceled` sediment; (2) `sync.md` already files "compaction of soft-deleted rows" as *deferred*, which means we've acknowledged the need for a purge path and not built it. Shapes to consider: a `things purge`/compaction verb that rewrites the local store *and* re-seeds the remote snapshot in one coordinated move (the only sync-safe way to truly drop rows), gated to terminal-status rows; or at minimum, a documented "this is the only delete you get, and here's why" so the next person doesn't go looking for `rm` and reach for raw SQL. The meta-signal: the first thing a power user does with a maturing tool is try to clean up their mess, and `things` has no clean answer for "this was never real, erase it."
