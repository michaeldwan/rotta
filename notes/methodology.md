# Methodology — working notes

> Working notes from the 2026-05-21 → 2026-05-23 design session. Not yet WORKFLOW.md. What's settled vs. what's still open is marked explicitly. The next session picks up from this file.
>
> Audience: the user and the agents they work with. Not a generalized methodology for the world. The "would another tool implement this" test does not apply.

---

## How we got here

The 2026-05-20 design session produced `WORKFLOW.md`, `JOURNAL_DIGEST.md`, `ROADMAP.md`, and a placeholder umbrella plan in `things`. Reviewing those, two problems surfaced:

1. The methodology had drifted into a tool-shaped frame ("the methodology `things` exists to support"). That subordinates philosophy to schema.
2. The iteration roadmap was bug-fix-shaped polish over current primitives, not a deliberate primitive design. Convergent shape rather than chosen shape.

The 2026-05-21 → 2026-05-23 session was a primitive-axis design pass. Cold-open interview, no priming with the existing schema. Output is this file. The reframe that anchored the session:

- Methodology is the artifact under development; `things` is the implementation that serves it.
- The current type taxonomy (issue / plan / task / note) was convergent, not deliberate. Pressure-tested it; most of it collapses.

---

## What's settled

### One primitive for work; status is the progression

There is *one* underlying primitive for things-to-be-done. The current `issue`, `plan`, `task` compiled types collapse into it. They differ only in *status*, not in *type*.

Status carries the full arc:

```
observed → ready → active → submitted → done
                                       ↘ canceled
```

- **observed** — captured. Pile-level. Goal may be fuzzy or absent. Decay-eligible. Weight-equal with other observations. Resists confidence-of-belief raising priority, because concrete-and-confident items crowd out fuzzy multipliers.
- **ready** — outcome and (optional) conditions are stated. Can be picked up by any agent without judgment. Replaces "open + has body + not blocked" derivation.
- **active** — claimed, being worked.
- **submitted** — doer claims complete against the stated outcome. Replaces `verified` (which read as past-participle "has been verified" but meant "awaiting verification" — wart).
- **done** — confirmer accepts against conditions. Terminal.
- **canceled** — terminal-not-shipping. Requires message.

The transition **observed → ready** is the *planning step*. It scales: a one-line bug fix and a multi-section architecture plan are the same transition, different size. Methodology principle: **if it's not worth articulating an outcome, it's not worth doing.** Every ready item has an outcome.

The collapse: no `plan` type, no `issue` type, no `task` type. Just work, at some status.

### Three primitives total in the substrate

- **Work** — the thing-to-be-done. Has status, outcome, conditions, edges. One shape.
- **Decision** — tied to a specific work item. Records an explicit choice that would normally live in a human's head. Constrains forward action. Exists as a primitive because agents lack continuous memory — the choice must be externalized to survive across sessions.
- **Commentary** — broader, looser attachment (to a work item, a scope, or the project). Describes past/present state. Has subtypes (complaint, win, observation) that carry strong meaning to human and agent readers. Generates *triage signal* — three complaints about the same friction is the input that becomes a real bug. Commentary is load-bearing because it surfaces *what doesn't exist yet*.

Functional distinction:

- Decisions **constrain forward action**.
- Commentary **describes state and surfaces signal**.
- Work **gets done**.

### Outcome and conditions as first-class fields

Required at the observed → ready transition. Two distinct fields:

- **`outcome`** — required at ready. The *what*. "User can sign up with email."
- **`conditions`** — optional. *Constraints that define success.* "bcrypt for storage; email verify 15min; no plaintext logs." Empty for tiny work; fills out for real plans. Same shape, different size.

The body stays free-form for narrative, context, decisions, rationale. Outcome and conditions are extracted as queryable, structurally validated fields.

### The tool's line: validation, not semantics

Two-layer enforcement:

- **Tool layer (hard).** Structural integrity. Required-presence rules (e.g. outcome non-empty at status=ready), edge validity, terminal-status-requires-message, valid subtypes. Commit fails on violation. If it's in the db, it's structurally trusted.
- **Skill layer (soft).** Semantic quality. "Is this outcome actually clear?" "Are these conditions testable?" "Should this be picked up at all?" Refusal at pickup time, surfaces back to the human or escalates.

The tool stays a substrate. The methodology lives in skills. Eventually LLM-eval layers join the skill side.

### Plan-vs-work session split

A session is either *planning* or *working*. Never both.

- **Planning sessions** sharpen a work item's outcome and conditions until they're sufficient for pickup. Nothing executes.
- **Working sessions** execute against a sufficient outcome. If the outcome turns out to be insufficient, the session **halts and bounces back** — does not re-plan in flight.

Mixing the modes risks the agent reshaping the plan to fit what it can do, or stalling on planning what isn't yet relevant. The separation is what makes autonomous work safe to leave running.

Corollaries:

- Agents picking up under-specified work do not plan it themselves. They reject or escalate.
- Planning sessions resist executing what they just planned.
- Skills probably differ: planning-mode vs. working-mode, with different defaults.
- The tool surfaces probably differ: `things plan <id>` and `things ready` are mode-appropriate.

### Edges carry methodology

Edges are workflow verbs, not metadata. The catalog:

- **`child_of`** — nesting / decomposition. A is part of B.
- **`contributes_to`** — *new.* Grouping toward a container (milestone, sprint, release, epic). Many-to-many. Closing the container doesn't close the contributors; they roll over.
- **`blocks`** — sequencing. A must finish before B.
- **`addresses`** — motivation → implementation. The bug report → fix link. Survives the collapse of `issue` as a separate type — both source and target are work items, the edge meaning is unchanged.
- **`supersedes`** — true replacement.
- **`duplicate_of`** — deduplication.
- **`relates_to`** — tangential discoverability.

The new edge `contributes_to` is what makes "organizational containers" (milestones, sprints, releases) work without being a separate primitive type. A milestone is a work item with an outcome ("v1 ships"), its own status, and other work items pointing at it via `contributes_to`. No new type. New relationship.

### Subtypes for clarity, facets for tagging

- **Subtypes** — known-shape labels (milestone, bug, feature, release). Help humans and agents contextualize what they're reading. Minimal system semantics — maybe default views or filtering hints. Behavior comes from edges and status, not from subtype labels.
- **Facets** — open-ended user-defined tags (area, topic, priority). Filter dimension only. No system meaning.

The pattern: when a class of work is common enough that consistent naming helps, elevate to subtype. Otherwise, facet.

### Focus is a query, not a state

"We're working on XYZ" is *session-level focus*, not a property of work items. Composes into ready:

```
effective_ready = status=ready
                  AND (no focus declared OR contributes_to current_focus)
                  AND no open blockers
                  AND no open child questions
```

No init step. No reshaping of data. Focus is ephemeral and lives at query time. Changing a query is cheap; restructuring data is expensive.

### Context lives at the smallest scope that fits

The boundary between `things` and `AGENTS.md` is a *gradient*, not a binary:

- Decision against a specific work item → lives in `things` as decision on that item.
- Decision applying to a whole area → attaches to area-level work item; propagates to children via inherited_context.
- Decision applying project-wide → `AGENTS.md` or scope-level context doc. Always-on.

Promotion flow is bidirectional. Decisions in `things` may be promoted to `AGENTS.md` when reach proves itself; instructions in `AGENTS.md` may be drafted/iterated in `things` first. Notepad → PR analogy: the substrate carries the work; the project carries the always-on context.

Implication: the methodology must name **two context-delivery mechanisms**:

1. **Always-on** — `AGENTS.md` + `things prime`. Every session sees this regardless of what's being worked on.
2. **Pick-up** — `things show <id>` with inherited_context. Only when working on something specific.

Both load-bearing.

### Built-in triage agent — direction, not now

Vision: `things triage` with pluggable LLM backend (openrouter, CF AI gateway). Reads observations, finds duplicates, flags stale items, queues planning sessions.

Near-term: skills + external agents do the same job. Tool stays a substrate.

When the built-in version eventually lands, the default should be **recommend-not-mutate.** `things triage --plan` returns a structured report; a separate agent or human applies the changes. Autonomy goes behind explicit flags with audit trails. Avoids the runaway-triage failure mode.

---

## What's open

### Project scope and context resolution

The biggest unresolved question. A project has a canonical identity. Many heterogeneous contexts resolve to it — repo on disk, fast worktrees, an obsidian draft folder, a related infra repo. **Context boundary, not security boundary** — agents in one project must not see things from another.

Two sub-questions:

1. **What is a project, conceptually?** A `things` row (`type=project`, or just a top-of-tree work item)? A config file in the repo? Implicit resolution from cwd → git remote → known project map?
2. **How does context resolve at runtime?** From obsidian, from a worktree, from a related repo — how does an agent know what scope it's in?

WORKFLOW.md's "Scope and where things live" section sketched four candidate shapes (no floating; floating with scope tag; implicit project anchor; scope-as-first-class). The rails frame can probably eliminate two quickly. Needs its own focused session.

### Full transition contract

We have the state names. We don't yet have the contract at each transition:

- **observed → ready** — who declares ready? Doer self-declares? Planner declares? Requires outcome field non-empty (tool layer); requires outcome to actually be clear (skill layer). What else?
- **ready → active** — any picker can claim, or scoped to focus? Does claiming require anything besides setting status?
- **active → submitted** — required message? Self-check against conditions? Run the conditions automatically where possible?
- **submitted → done** — who confirms (human, peer agent, both)? What does the confirmer check?
- **anything → canceled** — required message; what else?

This is where verbs meet methodology. Verbs probably fall out naturally from the transitions once the contract is specified.

### Decision vs. commentary boundary in practice

The boundary "decisions constrain forward / commentary describes" is clean in theory. Practice may blur — "scoped this down because of an unknown" is both a forward constraint and a state description. Worth testing against real cases before locking in.

### Questions — primitive or special case?

Working hypothesis: a question is a small work item with outcome "answer recorded." Block-on-clarification is derived: a work item with an open child question is effectively blocked. No separate primitive needed. Possibly an ergonomic verb (`things ask <parent> "..."`) over the same machinery.

The win we'd need to preserve: an agent able to halt cleanly rather than making a best-effort decision. That's an *affordance*, supportable without a new primitive — but worth confirming in real flows.

### Pressure-test against current db

The five-state status progression is a synthesis from interview. Whether it covers the real data in the current `things` db without forced fits is an empirical question. Read the db, sample representative items, see which don't map cleanly. Find what's missing.

### Saved views / focus mode as affordances

"Above-the-line / below-the-line" in a TODO is a boundary declaration, not a tag. The focus-as-query framing covers most of this, but a small affordance (saved focus configurations, focus mode toggle) might be worth designing. Not a new primitive; an operation on top of facets and edges.

---

## What this implies for existing artifacts

| Artifact | Status |
|---|---|
| `WORKFLOW.md` | Old. Has good bones but tool-shaped framing. Rewrite after projects is resolved. Keep as reference until then. |
| `ROADMAP.md` | Iteration sequence under old framing. Most iterations are now polish over old primitives. Don't delete yet — useful context. Retire when WORKFLOW.md is rewritten. |
| `JOURNAL_DIGEST.md` | Signal source. Still useful as evidence base. Retire when WORKFLOW.md is rewritten. |
| `JOURNAL.md` | Still active. Capture pattern remains until cheap-capture verbs ship in `things`. |
| `AGENTS.md` / `CLAUDE.md` | Reflects current `things` semantics. Needs eventual update to new framing — wait until methodology and projects are settled, then update alongside WORKFLOW.md. |
| Plan `01ks5ht5sqt2y0dx1bxxkgtypq` ("Rails for agent orchestration") | Body lists iteration areas under old framing. Don't decompose into subplans yet. Body should be updated alongside WORKFLOW.md rewrite. |

---

## Explicit non-goals for the next session

- **Do not file iteration subplans** in `things` based on the iteration list in the umbrella plan body or ROADMAP.md. Both reflect the old feature-push framing.
- **Do not implement features.** Methodology is still under iteration. Schema or surface changes now risk paving in something we'll revise.
- **Do not finalize names.** Status values (`observed`, `ready`, `submitted`), edge types (`contributes_to`), field names (`outcome`, `conditions`) are all subject to change after pressure-testing.
- **Do not promote this file to WORKFLOW.md.** WORKFLOW.md rewrite waits for projects to resolve.
- **Do not delete ROADMAP.md or JOURNAL_DIGEST.md.** Useful context now; retire when WORKFLOW.md is rewritten.

---

## What the next session should pick up

One of, depending on which is most tractable:

**a) Project scope.** The biggest open question. Resolves what a project is conceptually, how context resolves at runtime, and what the cross-project boundary looks like. Probably unblocks the most downstream work.

**b) Transition contract + verb surface.** Settle who can transition, what's required, what's enforced at each transition. Verbs fall out naturally from the contract. Probably resolves the question-as-primitive question along the way.

**c) Pressure-test against current db.** Empirical pass: read existing data, see which items don't fit the new status progression. Find what's missing before committing.

**d) WORKFLOW.md rewrite.** Once (a) is resolved, rewrite WORKFLOW.md from this file plus the projects resolution. Retire ROADMAP.md, JOURNAL_DIGEST.md, and the current WORKFLOW.md framing.

Order doesn't enforce. Pick what's tractable. (a) is highest leverage; (c) is cheapest and could happen first to confirm the foundation before going further.

---

## Confidence calibration

Honest take on which framings are most and least settled, because clean-sounding bullet lists are exactly the failure mode we warned against.

**Most confident** (user actively confirmed or originated):

- One work primitive, status as progression
- Three substrate primitives: work, decision, commentary
- Commentary as triage input (not decoration)
- Outcome required at ready; "if it's not worth articulating, it's not worth doing"
- Plan-vs-work session split
- Tool validates structure; skill validates semantics
- Subtypes for clarity, facets for tagging, edges carry behavior
- `contributes_to` as a new edge type rather than a new primitive
- Context as gradient between `AGENTS.md` and `things`
- Focus as query, not state

**Synthesized but should be re-confirmed before committing:**

- Exact state names (`observed`, `ready`, `submitted` — better names may exist)
- Outcome and conditions as two fields rather than one structured field
- Question-as-work-item rather than separate primitive (working hypothesis, not tested)

**Open / pending:**

- Project scope and context resolution
- Full transition contract
- Decision-vs-commentary boundary in practice

---

## Pressure-test 2026-05-27

**Session contract.** Outcome: confidence call on whether the five-state progression survives contact with the current db. Conditions: representative sample read across shape diversity; misfits named but not solved; explicit verdict (survives / survives-with-revision / breaks); calibration updated; non-goals (no data edits, no name finalization, no resolving the named misfits) respected.

**Sample.** 164 things in the db. Read across deliverable plans (Plans 01–07), concrete tasks (schema migrations, sync tasks), evidence-shape (11 issues), container-shape (umbrella plan, milestone placeholders), ideas (`Idea:` prefix), and canceled junk. Two zero-population categories cleared as non-signal: zero `note` rows (the type was added before a real capture path existed) and zero `verified` rows (the state was an accidental dead-letter; the new `submitted` does different work — doer self-validates against conditions, not handoff-to-human).

**Verdict: survives.** The five-state progression covers every work shape sampled. The misfits surfaced are adjacent-design gaps, not progression failures.

**Named misfits (each owed a follow-up session):**

1. **Issue-as-evidence has no clean status arc.** Issues are evidence with no outcome of their own; status tracks "live problem?" not "work done?" Three candidate resolutions (α evidence-shape lives in `observed` until the addressing work closes it; β evidence is commentary, not work; γ evidence is work with outcome "this is documented / closed by X"). Data weakly favors β; convention is closer to γ. Not resolved.

2. **Umbrella plans use `child_of` for grouping**, not decomposition. The current umbrella plan (`01ks5ht5sqt2y0dx1bxxkgtypq`) organizes iterations via child_of, but under the new model containers want `contributes_to`. Migration story needed.

3. **`type=plan` carries a size signal the collapse erases.** Reading "Plan 07: TUI v1" vs "TUI: fuzzy title filter" — the type label tells a reader "this is the big one." Under collapse, size signal has to come from subtype, tree-shape, or be lost. Open: which?

4. **Hollow milestone placeholders.** The two existing "milestone" items are type=task with empty bodies and no children/contributors. They map *in principle* under the new model; in practice they'd need backfill or deletion.

**Calibration update.** "Five-state progression as the right number of cuts" promoted from *synthesized-but-should-be-re-confirmed* to *most confident*.

**What this session did NOT resolve** (each is its own session):

- Evidence-shape (misfit 1) — the strongest finding; probably the next session worth running.
- Umbrella restructure (misfit 2) — likely waits on `contributes_to` shipping.
- Size signal (misfit 3) — small, can pair with the subtype design pass.
- Hollow milestones (misfit 4) — backfill task, not a methodology question.

**Meta-finding on the handoff itself.** The 2026-05-21→23 NEXT doc offered four candidate sessions (a)–(d) with recommendations, but did not articulate an outcome+conditions for any of them. That mirrored the same gap the methodology is trying to close in `things` work items. Sessions should begin by declaring their own outcome+conditions, including methodology sessions. NEXT.md handoffs should hand forward a contract, not a menu of directions.
