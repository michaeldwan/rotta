# things — the roadmap

> **Status: draft, not source of truth.** This document was written in the 2026-05-20 design session as a stepping stone toward filing the meta-plan in `things` itself. It exists as starting material for the session that does that filing — the iteration sketches here are first drafts to be pressure-tested per-area in dedicated design sessions, not committed sequence. The canonical roadmap will live in `things` as a meta-plan with subplans, at which point this file should be deleted. If you're reading this in a future session: don't update it; file the meta-plan and remove the markdown.
>
> The iteration sequencing in this draft over-weighted historical journal recurrence count vs current pain. Specifically: capture cost (iteration 1 here) is real but most of the journal entries describing it predate the heredoc/NDJSON fixes that landed. Use the journal *digest* (`JOURNAL_DIGEST.md`) plus current behavior, not raw recurrence counts, when sequencing.

This is the current best guess at how `things` evolves from where it is today toward the destination sketched in WORKFLOW.md. It is *not* a decomposed-into-ingredients plan. Each iteration ships value on its own; each can be picked up independently once its prerequisites are met; the sequence after the next two iterations is suggested, not committed. The point of writing it down is to give a fresh agent (or human) enough framing to pick up any single iteration without having to re-derive what comes next.

This document is itself iterative. Every shipped iteration is a chance to learn what the next one should actually be. If the sequence below stops matching reality, update it.

See WORKFLOW.md for the methodology this implements. See DESIGN.md for the technical architecture.

---

## Where we are today

`things` is roughly the car in scooter → bicycle → motorcycle → car → rocket. It works. A week-plus of solid dogfooding has proven the load-bearing surfaces (see `JOURNAL_DIGEST.md` for the long-form evidence). The tool is being used to manage its own development, and that loop is genuinely productive.

Load-bearing wins to protect — any iteration that touches these surfaces must preserve them:

- `things ready` as eligibility filter (no ranking), with `--scope` and `unblocks` count
- `inherited_context` on `show` carrying parent body down the tree
- NDJSON I/O + `--body` + `--fields` projection
- Edge hydration (titles+status inline)
- Single-call orientation: one `show` is enough to start work
- Plans-as-things (`type=plan` in the db, no markdown plans directory)
- Terminal-message rule producing a real audit trail
- Auto-injected `prime` via plugin (Claude Code, OpenCode)
- The bug-report-vs-implementation pattern with `addresses` / `supersedes`

Current friction the journal validates as worth fixing — these become the next iterations:

- Capture cost: filing a note still requires `things new --type note ...` with JSON
- Status-mutation tax: status flips still require JSON ceremony despite `--body` rename
- Plan filing: 17–31 calls per plan; graph assembly requires manual ID copying
- Queue trustworthiness: addressed issues, duplicates, superseded items still appear in `ready`
- Verified dead-letter: tickets sit `verified` until the user hand-fishes; name fights spec
- No surface for recurring signal; the journal counts recurrences manually

---

## Iterations

Each iteration is a shippable improvement. Each is one session of focused work for a competent agent (though the more design-shaped ones may take more). Each is followed by a "What it unlocks" — the dependencies it enables, not the work that must happen next.

### 1. Cheap capture verbs (`comment`, `ask`, `decide`)

**The bicycle. Replaces the most validated friction in the project's history.**

What ships:
- `things comment <id> "..."` — creates a `type=note subtype=comment` addressed to `<id>`
- `things ask <id> "..."` — creates a `type=note subtype=question`
- `things decide <id> "..." --message "..."` — creates a `type=note subtype=decision` terminal at create
- Underlying schema: note `subtype` enum extends from `question | decision` to `comment | question | decision`
- `things new --type note` still works for the full surface

Why now:
- The quoting tax is the most recurrent friction in the journal (8+ recurrences across two phases). The `runStream` fix closed the parser side; the verb-level ergonomics are the next mile.
- Cheap capture is the precondition for retiring `JOURNAL.md`. Right now agents face an asymmetry: appending to JOURNAL.md is one Edit call, filing a note is a heredoc-quoted JSON payload. Until capture costs roughly the same as the markdown file, signal flows the wrong way.
- Three distinct intents map to three distinct verbs cleanly. Schema stays unified.

Success criteria:
- Filing a comment is one line, no JSON, no heredoc.
- An agent can `things comment <id> "..."` mid-flight without breaking flow.
- The next iteration (retire JOURNAL.md) becomes obviously possible.

What it unlocks:
- Iteration 4 (verified queue + comment-driven friction reports)
- The eventual retirement of JOURNAL.md as a separate artifact
- Iteration 7 (recurring-signal mechanism) — needs cheap capture to generate the signal

### 2. Trustworthy queue: `addressed`, `duplicate`, `superseded` effective_status

**The motorcycle. Closes the queue-correctness gap that's been open since the report/implementation vocabulary firmed up.**

What ships:
- New `effective_status` values: `addressed`, `duplicate`, `superseded`
- Derivation rules:
  - `addressed` — thing has incoming `addressed_by` from an `open` or `active` source (conditional)
  - `duplicate` — thing has outgoing `duplicate_of` edge (permanent while edge exists)
  - `superseded` — thing has incoming `supersedes` edge (permanent while edge exists)
- `things ready` filters all three out by default
- `things show` surfaces the derived state with the reason
- `prime` documents the edge × effective_status matrix as a table

Why now:
- This is the original session-starting ticket (`01ks37rxw7g2q9063g6qhp5j2w`). The vocabulary work is done; the queue derivation is the remaining gap.
- Without this, the bug-report-vs-implementation pattern leaks back into the queue: agents see both the issue and its implementation as ready, recreating the ambiguity the pattern was meant to fix.
- Tightly scoped: one derivation function, three rules, integration tests for each. Likely one session.

Success criteria:
- An open issue with an open implementation does not appear in `ready`.
- A duplicate-marked thing does not appear in `ready`, regardless of canonical's status.
- A superseded thing does not appear in `ready`, regardless of replacement's status.
- `show` makes the state visible so the agent isn't confused about why a thing isn't pickable.
- `prime` carries the matrix so future agents don't have to derive it from code.

What it unlocks:
- Genuinely trustworthy `ready` (the J1 trustworthiness target from the design conversation)
- Foundation for additional derived states (e.g., `awaiting_answer` in iteration 6)

### 3. Convenience verbs for status transitions

**Hot-path mutation ergonomics. The least design, most ergonomic-win iteration.**

What ships:
- `things active <id>` — set status to active
- `things done <id> --message "..."` — set status to done with required message
- `things cancel <id> --message "..."` — set status to canceled with required message
- `things open <id>` — set status back to open (for un-canceling, recovering from premature done)
- All four under the hood are sugar for `things update <id> --body '{"status":"..."}'`

Why now:
- The status-mutation JSON tax is journaled multiple times after `--json` → `--body` rename. The body wrapper didn't help when the payload is `{"status":"active"}`.
- "Five tickets × two transitions = 10 calls of `things update <id> --json '{"status":"active"}'`" is the kind of friction that adds up across every session.
- No design risk: pure ergonomic sugar over an existing operation.

Success criteria:
- Status flips in execution loop drop from JSON-ceremony to one short command.
- No surprising behavior — the verbs do exactly what their longhand equivalents do.

What it unlocks:
- Cleaner execution loops, more readable session transcripts.
- Foundation for the `awaiting_verification` rename (iteration 4) — once status verbs exist, a rename of one of them is local.

### 4. Confirmer surface + `awaiting_verification` rename

**Closes the verified-state dead-letter (second-loudest friction in the journal).**

What ships:
- State rename: `verified` → `awaiting_verification` (or another name that reads as "pending verification," not "has been verified")
- New surface: `things confirm` — returns things in `awaiting_verification` plus answered question notes awaiting human confirmation
- Optional hook: end-of-session nudge if there are unconfirmed items in the user's scope
- `things prime` documents both

Why now:
- Verified dead-letter is journaled 4+ times in a single session. "The user is acting as the verified queue" — this is exactly the workflow-in-human-memory failure the rails frame is meant to prevent.
- The rename is trivial mechanically (one state, one prime entry, a few tests).
- The confirmer surface is the missing twin of `ready`: `ready` finds work for the next doer; `confirm` finds work for the next confirmer.

Success criteria:
- No state with a "past participle implies done" name reads as "awaiting action."
- A user can run `things confirm` and see exactly what's waiting on them.
- Tickets in `awaiting_verification` don't sit longer than the user's typical confirm cadence.

What it unlocks:
- Foundation for the future "action queue" with desktop notifications (deferred — see Beyond the rocket).
- More agents finishing work in the proper `awaiting_verification` state instead of going straight to `done` to avoid the dead-letter.

### 5. Compound operations: batched create-and-link

**Plan filing in one or two calls instead of 20.**

What ships:
- Within an NDJSON stream, support `parent` / `addresses` / `blocks` / `relates_to` fields that resolve to edges using positional references to prior lines in the same stream (`@1`, `@2`, etc.) or by `ref` slug
- One streamed call files a whole plan tree: parent plan, children, edges, properties — atomically
- Existing `link` / `unlink` continue to work for after-the-fact relationships

Why now:
- Plan filing is the most-call-heavy operation in the system. 17–31 calls per plan was the journaled pattern, even after NDJSON shipped for bodies.
- The remaining friction is graph assembly: "I still had to manually copy IDs from `new` output into the bulk `link` payload." Resolving forward-references in the stream removes the copy step entirely.
- Long-running ticket exists (`01krjfjexyt1h6by7fsge2cpyq`). The design has matured enough that a concrete implementation is finally tractable.

Success criteria:
- Filing the meta-plan + its child plans + their interconnecting edges fits in one batched call.
- The agent never copies an ID from one call's output into another call's input within a single plan-filing operation.
- Schema for forward-references is unambiguous and round-trips cleanly through NDJSON.

What it unlocks:
- Cheaper plan iteration: the cost of "let me rewrite this plan with different decomposition" drops sharply
- Foundation for collaborative planning (deferred): rapid plan revisions become cheap enough to encourage exploration

### 6. Question notes as first-class blockers (emergent maturity signal)

**Pick this over the numeric confidence-gradient feature. Question notes carry more signal than a scalar.**

What ships:
- New `effective_status` value: `awaiting_answer` (thing with one or more open `ask` notes attached)
- `ready` filters out things with `awaiting_answer`
- `show` surfaces "open questions" as a top-level field, separate from raw edge list
- A plan with `awaiting_answer` status is *by definition* not pickable — the questions must resolve first

Why now:
- Direct quote from the journal: *"If we only do one of these: question notes carry more signal than the scalar."* That settles the design choice.
- Question notes already exist as a primitive. This is purely derivation + UI.
- Maturity-on-plans emerges naturally: a plan with no open questions is ready to execute; a plan with open questions isn't, regardless of how thorough the body looks.
- Doesn't require adding a `readiness` enum or any new schema. The signal is already in the graph.

Success criteria:
- An agent picking up a plan with open questions is *prevented* from picking it (not just warned).
- The questions surface visibly when the agent runs `things show <plan>`.
- Resolving a question (status → done) re-opens the parent to `ready` automatically via the derivation.

What it unlocks:
- A genuine maturity signal on plans without any new primitive
- Foundation for the longer-horizon plan-review-as-verb work (iteration 8): plan-review can file questions as the mechanism for "this needs author attention"
- Closes the door on the numeric-confidence design path (which the journal already cautioned against)

### 7. Recurring-signal mechanism

**The squeaky-wheel mechanic that the journal proves by demonstration but has no ticket for.**

What ships:
- Each `comment` (and possibly each `update`) on a thing increments an activity counter and refreshes its freshness timestamp
- New facet / surface: `things hot` (or similar) — things with high recent activity, sorted by activity, scoped by cwd
- Decay: things untouched for N days fade in the surface (config-tunable, defaults TBD)
- `show` includes a brief activity summary: "5 comments in last 14 days from 3 sessions"

Why now:
- The journal itself demonstrates the value: the heredoc tax got prioritized partly because it was journaled six consecutive sessions. The mechanism for noticing was manual counting.
- No ticket exists for this yet — the design conversation surfaced it as a real gap, and the digest names it as an "open thread."
- This is the foundation under the entire Reflect stage. Without automatic decay and activity-driven freshness, Reflect-as-explicit-verb has nothing to operate on.

Success criteria:
- Things that get repeated comments float in the activity surface automatically.
- Things that haven't been touched in a long time fade automatically.
- An agent or user can identify "the things people keep mentioning" without manual count-keeping.
- Squeaky-wheel emerges from data, not from agent discipline.

What it unlocks:
- Iteration 8 (collaborative planning + plan-review automation) — review findings as comments contribute to activity signal, which drives plan attention
- The full Reflect stage as a workflow surface
- Foundation for the longer-horizon prioritization-decay-strategic-focus work

### 8. Plan quality: maturity, success criteria, plan-review automation, lifecycle hooks

**The biggest iteration, and the one that most closes the J9 collaborative-planning frontier.**

What ships:
- Plans gain a structured "Success criteria" surface (either a top-level field or a structured section in the body that `show` extracts)
- Plan-review becomes a first-class verb (`things review <plan>`) that invokes a configured reviewer (skill / subagent) and writes findings as `comment` and `ask` notes attached to the plan
- Plan-review extends to leaves: each child task is reviewed for "could I execute this without asking questions?"
- Lifecycle hooks: configurable workflow injection at stage transitions (e.g., "run code-review before close," "run linter before verify"). Stored per-scope or per-project, so agents don't re-prompt every session.
- Verify-stage explicit support: `things verify <id>` runs the success-criteria checklist semi-automatically (where automatable) and surfaces the rest

Why now:
- All the unaddressed J9 frontier from the design conversation lands here.
- Depends on cheap capture (iteration 1), question-notes-as-blocker (iteration 6), and arguably recurring-signal (iteration 7). Doing it earlier would be premature.
- This iteration probably decomposes into several sub-iterations once it gets started. That's fine — it's where the rocket-shaped work begins.

Success criteria:
- A "ready" plan has structured success criteria that the implementer can self-check against.
- Plan-review can be invoked as a verb, with findings landing in the graph automatically.
- Per-project rituals (review-before-close, lint-before-verify) fire automatically without per-session prompting.
- The full Plan stage as described in WORKFLOW.md is operational.

What it unlocks:
- Confident handoff from plan-author session to execution sessions
- Closes much of the J9 collaborative-planning frontier
- Foundation for the deferred "PR-review-style UX" (which sits in the longer-horizon section)

---

## Foundational design work, sequenced alongside

Not every important iteration is shippable code. Some require design first, and that design should happen in parallel with the iterations above, not after them.

### Scope and project-level capture

The hardest open question from WORKFLOW.md. Where does a parentless thing live? What carries "project-level meta" — comments about the project as a whole, conventions, "campground rules"?

This needs a dedicated design pass with a real proposal before it's ready to ship. It does *not* block iterations 1–6. It probably gates iteration 8 (because lifecycle hooks need somewhere to live) and the longer-horizon dynamic-`prime` work.

### Synthesis: from chronological log to readable narrative

`things log <id>` is chronological and flat. JOURNAL_DIGEST.md exists because the raw journal became unusable above a certain size; the same will happen to `log` for any thing with months of attached notes.

Likely shape: an agent action (`things synthesize <id>`) supported by the data shape, not a baked-in synthesis layer. Needs design before any code.

### Edge type vocabulary

Two specific holes the journal calls out:
- "Incurs debt / requires followup" — `relates_to` is doing too much work
- "Design precedent / informs / constrains" — same overload

Probably a small expansion to the edge enum after one focused design pass. Don't expand it speculatively — wait until concrete cases force the cut.

---

## Beyond the rocket (longer-horizon)

These are real and on the radar but not sequenced into iterations because they need either more design or external dependencies. WORKFLOW.md's Frontier section is the authoritative list; brief summary here:

- **PR-review-style collaborative planning UX.** Painful gap in this very design session — typing long inline reviews into a terminal scrollback. Probably web app or TUI; significant product surface; probably depends on iterations 1, 6, 8.
- **Action queue with desktop notifications.** The natural evolution of iteration 4. The user is requested into the loop with click-through to context.
- **Dynamic `prime` per scope.** Compose base content with scope-specific content. Depends on the scope/project-anchor design.
- **MCP / native tool-call integration.** Bypass shell quoting entirely for harnesses that support it. Cuts the unavoidable-cost floor that iteration 1 plus heredoc can't fully reach.
- **Issue and plan subtypes.** Bug/feature/chore on issues; roadmap/design/implementation/experiment on plans. Probably one design pass after we've seen which subtypes prove themselves through use.
- **Cross-ticket synthesis surfaces.** "Show me the journey of this plan across sessions" without an agent reading every comment.

---

## How to use this document

For a fresh agent picking up roadmap work:

1. Run `things ready` to find a pickable iteration. The roadmap suggests sequence but doesn't enforce it — if iteration 1 ships before iteration 2, but you have context loaded for iteration 5, picking 5 is fine.
2. Read the iteration's section here. The "What ships" + "Success criteria" lines are the executable spec.
3. File a `plan` (or pick up an existing one) that implements the iteration, with `addresses` back to the relevant issue if one exists.
4. Plan body should match the WORKFLOW.md plan checklist — problem, smallest first version, successive versions, knowns/unknowns, decisions, rejected alternatives, success criteria.
5. Ship the iteration. Then update this document to mark it landed and reflect what was learned.

For a future design session:

This document captures one moment's best guess. The sequence will shift as iterations ship and reveal what's actually needed next. Resist the temptation to defend the original sequence against new evidence — that's the waterfall trap the rails-and-iteration philosophy is meant to avoid.
