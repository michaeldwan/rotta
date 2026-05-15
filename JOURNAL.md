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
