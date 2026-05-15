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
