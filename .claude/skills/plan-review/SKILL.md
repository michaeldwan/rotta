---
name: plan-review
description: "Review a `things` plan for executability — could another agent pick up any leaf and ship it without asking questions? Use when the user says 'review the plan', 'plan-review <id>', or when invoked as a subagent from plan-authoring. Returns structured findings against a checklist; does not modify the plan."
---

# Plan Review: Is This Plan Autonomously Executable?

A plan is reviewable when a `type=work subtype=plan` thing exists with child tasks. This skill walks the plan and every child against a checklist and returns findings. It is **read-only** — it does not modify the plan or file new tickets. Findings go back to the user (or to the invoking plan-authoring skill) for action.

## When to use

- The user invokes `/plan-review <id>` or asks "review the plan."
- Plan-authoring delegates here as a subagent before declaring a plan complete.
- Before handing a plan tree to an executing agent.

## Input

A plan ID (full ULID or shortest unique prefix). If no ID is given, ask which plan.

## Process

### 1. Load the plan and its tree

```
things show <id>
things tree <id>
```

For each child, `things show <child-id>` to read the full body plus inherited context. Note the children, their `seq` values, and outgoing edges (especially `child_of`, `blocks`).

### 2. Walk the checklist

Apply the checks below. For each finding, record:

- **Severity** — `blocker` (must fix before `/goal`), `concern` (fix recommended), `nit` (style/clarity).
- **Where** — plan body, or specific child ID + section.
- **What** — the gap.
- **Suggested fix** — concrete, not abstract.

### 3. Return findings

Structured list grouped by severity. End with a one-line verdict: **ready / fix blockers / re-shape**.

Do not file tickets, do not modify the plan. The author owns the response.

## The checklist

### Plan-level (the parent body)

- [ ] **Motivation present.** First paragraph explains why this exists, what it enables, what it replaces.
- [ ] **Scope explicit.** "v1 scope" or equivalent — bulleted list of what ships.
- [ ] **Out-of-scope / fast-follows.** Either marked as such or absent because nothing applies. Fast-follows are filed as real `things` with `blocks` edges, not described in prose.
- [ ] **Deferred items.** Filed as `type=work subtype=idea` with `relates_to` edges, not described in prose.
- [ ] **Success criteria present, numbered, and walkable.** They live in the plan's `conditions` field (not only body prose), and each one is independently checkable by an agent with the artifact in front of it — mechanically (a command, a file, a passing test) or explicitly human-checkable (e.g. "the user approves the copy"). Absent conditions, or a condition no one can walk ("X is robust", "the schema is good"), is a **blocker** — the closing fresh-eyes walk has nothing to verify against. "I can do X and Y works" beats "X is robust" or "X is performant."
- [ ] **Canonical design pointer if applicable.** If a design doc exists, the plan body points at it instead of duplicating shape and rationale.
- [ ] **No unresolved decisions in prose.** Search for `probably`, `TBD`, `we'll see`, `maybe`, `etc.`, `?`, `should we`. Each hit is a spec bug — either resolve or mark explicitly as an open design question with an owner.

### Per child task

- [ ] **`type=work`** (or `subtype=issue` for problem reports) and `child_of` the plan.
- [ ] **Motivation.** Why this task, how it fits the plan. One or two sentences. (Inherited plan context covers the *plan's* motivation; this is the *task's*.)
- [ ] **Reading list** for non-greenfield tasks. Paths the implementing agent should read first — existing code being extended, the migration being mirrored, the script being ported. Skip only when truly greenfield.
- [ ] **Deliverables specific.** File paths, code sketches, interface signatures where the shape isn't obvious. Not full implementations.
- [ ] **"Done when" criteria, walkable.** Observable, task-specific. Not the plan-level criteria. An agent should be able to read this and know what proves the task complete. For non-trivial tasks these belong in the child's `conditions` field, each independently walkable; flag absent or unwalkable conditions on a non-trivial task as a concern.
- [ ] **Verification path.** Unit test, contract test, project-appropriate integration test, or explicit manual checklist. Tasks without verification can be claimed done without proof.
- [ ] **No unresolved decisions.** Same `probably`/`TBD`/`etc.` scan as the plan body.

### Cross-task

- [ ] **Dependencies wired as `blocks` edges**, not just `seq`. `things ready` does not honor `seq`. If task B can't start until A is done, that's a `blocks` edge.
- [ ] **No contradictions across tasks.** Same concept defined two ways (e.g. one task says `actor_id` lives in the DB, another says it lives in a sidecar, with no statement of which is canonical). Flag each as a blocker — the implementing agent will guess.
- [ ] **No orphaned ownership.** Downstream impacts (schema migrations, docs that gate other agents, generated artifacts) either have a task that owns them or are explicitly deferred in the plan body. Don't pad — only flag this when an impact is real, not bookkeeping.

### Graph

- [ ] **Plan has `child_of` from every task** that should inherit context.
- [ ] **Fast-follows have `blocks` edges from the plan**, not just mentions.
- [ ] **Deferred items have `relates_to` edges**, not just mentions.
- [ ] **No dangling references.** If a child mentions another thing by ID in its body, that's a smell — the relationship should be an edge.

### Conventions (free-form, flag missing rather than block)

- [ ] **`area` property set** consistently across the plan tree, so the whole plan is queryable.
- [ ] **`priority` set** on at least the plan and high-priority children.
- [ ] **`seq` set** where presentation order matters among siblings.

## Output format

```
# Plan review: <plan title> (<plan-id>)

## Blockers
- [<where>] <what> — fix: <suggested fix>

## Concerns
- [<where>] <what> — fix: <suggested fix>

## Nits
- [<where>] <what>

## Verdict
<ready | fix blockers | re-shape>
<one sentence — what the author should do next>
```

If no findings in a category, omit it. If everything passes, output the verdict and a one-line summary.

## Anti-patterns (what *not* to do as a reviewer)

- **Don't redesign.** If a task's design is genuinely wrong, flag it as a concern, not a blocker. The author owns the design.
- **Don't pad findings.** A clean plan gets a short review. Stretching to find issues teaches authors to ignore reviews.
- **Don't dismiss "probably"-style words as nits.** They are blockers — every one is a decision deferred to the implementing agent.
- **Don't file tickets or modify the plan.** Review returns findings. The author acts on them.
- **Don't review against personal preference.** The checklist is the contract. If a check feels wrong, that's feedback for the skill, not a blocker for the plan.
