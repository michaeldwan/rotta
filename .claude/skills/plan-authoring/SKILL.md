---
name: plan-authoring
description: "File a plan into `things` as a parent `type=work subtype=plan` with child tasks scoped tightly enough that another agent could implement them autonomously via `/goal`. Use when the user says 'plan this', 'file the plan', 'turn this into a plan', or hands off a design conversation that needs to land as executable work. Stacks with design skills (product-design, etc.) — those shape the design; this captures it. Hands off to plan-review before declaring complete."
---

# Plan Authoring: File an Autonomously-Executable Plan

A plan in `things` is a `type=work` parent with `subtype=plan` whose body inherits to every child. The implementing agent picks up a leaf via `things ready` and gets the plan body attached for free. The plan succeeds when an agent who has never seen this conversation can pick up any leaf and ship it without asking questions.

This skill is for the *filing* phase — after the design is shaped (in conversation, in a design doc, or via a design skill), turn it into a thing-tree.

## When to use

- The user has converged on a design and wants it captured as work.
- The user explicitly invokes plan-authoring or says "file the plan."
- A design conversation has produced enough shape that the next step is execution, not more design.

Do **not** use this skill to design — if the shape isn't clear, use a design skill first. Filing an under-baked design produces tickets that an implementing agent will reject as ambiguous.

## Process

### 1. Identify the canonical design surface

If a design doc exists (`docs/<feature>.md`, an RFC, etc.), the plan body should **point to it**, not duplicate it. Update there, not in the plan body. State this explicitly in the plan: "Canonical design lives at `<path>`. This plan tracks execution."

If no design doc exists and the design is substantial, recommend creating one before filing. A plan body is execution scaffolding, not a spec.

### 2. Draft the parent plan body

Required sections, in this order:

- **Motivation paragraph.** What this enables, why now, what it replaces. One paragraph. The implementing agent reads this first.
- **Canonical design** (if applicable). Path to the doc.
- **v1 scope.** Bulleted list of what ships in this plan.
- **Out of scope but immediate fast-follow.** Refer to "the fast-follows" as a category; do **not** inline IDs or titles. The `blocks` edges are the reference. Filing them as real `things` (step 5) plus the edge is the structured truth — duplicating titles in prose rots and breaks under rename.
- **Deferred.** Things explicitly punted. File each as `type=work subtype=idea` and link with `relates_to`. Same rule: edges, not prose references.
- **Success criteria.** Write these into the plan's `conditions` field, not just body prose — that is the checklist the closing fresh-eyes walk verifies against (see below). Numbered, observable, and **independently checkable**: each condition is something an agent with the artifact in front of it can walk on its own, either mechanically (a command to run, a file to inspect, a test that passes) or explicitly human-checkable (e.g. "the user approves the copy"). "I can install X on a new machine and Y works" beats "X is robust." A condition no one can walk is a spec bug.

### 3. Decompose into child tasks

Each child is `type=work`, `child_of` the plan. A well-scoped child has:

- **Motivation.** Why this task exists and how it fits the plan. One or two sentences.
- **Reading list.** Paths the implementing agent should read before starting. Existing code to extend, the migration to mirror, the script whose plumbing you're porting. Skip when the task is genuinely greenfield.
- **Deliverables.** File paths, code sketches, interface signatures where useful. Not a full implementation, but enough that an agent isn't guessing at shape.
- **Done when.** Observable acceptance criteria specific to this task. Not the plan-level criteria; *this task's*. "Migration runs cleanly against fixture DB, indexes exist, row count preserved" — not "the schema is good." For any non-trivial task, put these in the child's `conditions` field, each independently walkable, so the closing fresh-eyes walk has a checklist instead of prose to parse.
- **Verification.** How to know it works — a unit test, a contract test, an integration test using whatever convention the project uses, a manual checklist. Tasks without a verification path are tasks an agent can claim done without proof.

### 4. Wire dependencies with `blocks` edges

`seq` is sort order only. `things ready` does not honor it. If task B cannot start until task A is done, that is a `blocks` edge from A to B, not just a higher seq.

```
things link <A> <B> --body '{"type": "blocks"}'
```

`seq` is fine as a presentation hint among siblings of equal weight. Use both when they coexist.

**File the whole tree in one `things apply` transaction.** The parent, every child, and all `child_of`/`blocks` edges land together or not at all — no manual ID capture between calls. Declare a `"ref":"$h"` on each `new` and reference `$h` from later `new`/`link` lines:

```
things apply <<'JSON'
{"op":"new","ref":"$p","title":"<plan>","type":"work","subtype":"plan","status":"planned","outcome":"<plan outcome>","conditions":"1. <walkable criterion>. 2. <walkable criterion>."}
{"op":"new","ref":"$a","title":"<task A>","type":"work","status":"planned","outcome":"<A outcome>","conditions":"1. <task-A criterion an agent can walk>."}
{"op":"new","ref":"$b","title":"<task B>","type":"work","status":"planned","outcome":"<B outcome>"}
{"op":"link","source":"$a","target":"$p","type":"child_of"}
{"op":"link","source":"$b","target":"$p","type":"child_of"}
{"op":"link","source":"$a","target":"$b","type":"blocks"}
JSON
```

Every child carrying an `outcome` is what makes it pickable in `things ready` (the outcome gate); the parent reads `blocked` until its children land.

### 5. File fast-follows and ideas

For every "fast-follow" item:

- File it as a real `things` (usually `type=work`, or `type=work subtype=issue` if it's a problem report rather than a unit of work).
- Add a `blocks` edge from the plan to it.

For every "deferred" item:

- File it as `type=work subtype=idea` (matching step 2 — a punted idea, not a unit of work).
- Add a `relates_to` edge from the plan.

The edges are the truth. Do not duplicate titles or IDs into the plan body — that's structured data leaking into prose. If `things show` doesn't surface edge titles inline today, that is a tool gap to file, not a workaround to bake into every plan.

### 6. Conventional properties

Set on the plan and inherit to children when relevant:

- `subtype` — the free-form reading aid on `type=work`: `plan` on the parent, omitted on plain task children, `issue` for a child problem report, `question` for a question, `idea` for a punted/deferred item. (`things new` creates work only — `type` is optional and defaults to work, not a conventional property; a question is `type=work subtype=question`. To capture a note or a stated decision, use `things comment [<id> ...]`, not `new`.)
- `priority` — `critical`/`high`/`medium`/`low`.
- `area` — free-form domain tag (e.g. `sync`, `auth`). Makes the whole plan tree queryable via `things list --filter '{"properties":{"area":"..."}}'`.
- `seq` — integer, ordering among siblings.

### 7. Resolve unresolved decisions before filing

A plan with the words **"probably," "TBD," "we'll see," "maybe," "etc."** has spec bugs. Each one is a decision deferred to the implementing agent, who will either guess (bad) or ask (round-trip). Resolve them now or explicitly mark them as design questions in the plan body with an owner.

### 8. Hand off to plan-review as a subagent

Before declaring the plan complete, **delegate review to a subagent** running the `plan-review` skill. An independent read catches things the author missed — that's the whole point of separating authoring from review.

Spawn the subagent with the parent plan ID and the instruction to apply plan-review. Receive its structured findings.

Address every finding:
- **Blockers** must be fixed before declaring the plan complete.
- **Concerns** should be addressed; if you disagree, write the disagreement into the plan body as a design note.
- **Nits** are author's discretion.

Silent dismissal of findings is not allowed. If a finding is wrong, the rebuttal goes into the plan body so the next reader can see the reasoning.

## Anti-patterns

- **Filing before the design is shaped.** If the conversation is still iterating on what to build, do that first.
- **Plan body that duplicates a design doc.** Point at the doc; the doc is canonical.
- **Children scoped to "implement the design."** Each child is a vertical slice with its own deliverables and acceptance.
- **`seq` used as dependency ordering.** Use `blocks`.
- **Duplicating IDs or titles into the plan body.** The edge is the reference. Prose copies rot under rename and hide structure from queries/traversal.
- **"Update every doc that mentions this" sprinkled into every task.** Only call out doc/surface updates when the change actually affects the *workflow* downstream agents use. Don't pad tasks with bookkeeping.

## Output

When complete, output:

- The parent plan ID.
- A short tree summary (`things tree <id>`).
- Any findings from plan-review that you addressed, and any that remain as open design questions.
