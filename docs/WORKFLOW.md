# The `things` workflow

Why the tool exists, the model it runs on, and what the human does versus what agents do.

## Why this exists

You work through agents now. The work you want done — "fix the pi extension", "add file attachments", "improve backups" — gets done by agent sessions. The two places intent lives today both fail:

**The session cannot be the unit of work.** One session holds the kickoff prompt, the refinement, the plan, the implementation, the iteration, the delivery review. It degrades as it grows, it dies when it ends, and nothing survives it. It can't run in parallel, can't be handed off, can't run autonomously, and offers no way to manage context deliberately. It cannot scale past one sitting.

**The plan file cannot be the unit of intent.** A plan written as a markdown file is a monolithic declaration made before the work starts. It cannot change shape as execution reveals new information, and it has no home for discoveries made along the way — they either derail the work or evaporate.

`things` replaces both. The jobs it does:

1. **Get the work you set out to do done — and done correctly.** The tool forces you to say what you're actually setting out to do, what "done" means, and what "correct" means. Nothing runs without a goal, and declaring the goal is often the harder part.
2. **Give intent a durable home outside any session.** Sessions come and go; the work persists, carries its own context, and any agent can pick it up cold.
3. **Keep the goal fixed while the path changes.** What you approved is the outcome. The route to it — the tasks, their order — changes as execution learns things, without touching the outcome.
4. **Nothing discovered gets lost.** Things worth addressing separately are captured where they came up, without derailing the work in flight.
5. **Automate the iteration loop.** Instead of one-shot execution and hoping, the loop keeps correcting toward what you actually want: execute, verify, put the real thing in your hands, fold your reaction back in, go again. Corrections and refinements are the loop working, not rework.

## The project and the interfaces

Each project has its own SQLite database. On Cloudflare, it lives in a
Durable Object. A project can span several repos, and its graph is confined
to that project. The harness sends the project in the `X-Things-Project`
header to `/mcp`. Claude Code and pi use `THINGS_PROJECT`, the repo's `things.project` Git
config, or its `origin` repository name, in that order. Codex uses the Git settings. Thing IDs are integers
within the project, written `#42` in prose and `42` in tool input. An imported thing's legacy ID is its `thing_oid`
property, which `list`'s properties filter finds; the dashboard still resolves
legacy IDs as aliases.

Humans inspect the dashboard at `/<project>/`; agents use MCP operations.
Claude Code's `/things:plan`, `/things:execute <id> [<id>...]` and
`/things:triage`, or pi's `/things-plan`, `/things-execute <id> [<id>...]`
and `/things-triage`, load the procedures from the server's `prime` tool.
The procedure is current at the server, not copied into a shell-command recipe
or this doc. Planning starts only when you ask to plan; exploring an idea isn't
permission to file executable work.

When developing things itself, read the real task spec from the live MCP
backlog and verify changed behavior on dev or scratch data. A demo record in
the live store isn't disposable -- deletion has no undo. See
[../AGENTS.md](../AGENTS.md) for store and installation boundaries.

## The model

Every record is one of three **types**, written on the row:

- **A note** — a noticing, captured by you or an agent: a bug, an idea, a friction, a hot take. Notes wait to be read, folded into plans, or closed.
- **A task** — work to do inside a plan. A task's spec is its title, body, and inherited context, and it closes on the executor's own judgment that the work is complete. A task is a step, and a step is not graded on its own; what is graded is whether the plan holding it achieved its ask. The shape test for the line: *could this have been asked for on its own — can you say what someone would have asked for, and how you'd know they got it?* "Update the imports" — no: a task. "Add the CSV export" — yes, someone could have asked for that alone: a nested plan, carrying that ask as its goals. Nothing requires a task to be covered by a goal. Tasks may nest under tasks; either way the chain roots in a plan, and the plan's goals are what get verified.
- **A plan** — work with goals. Declaring goals is planning starting, and a plan is ready to execute once you've approved its goals, by which point planning has made it whole: context complete, the decomposition into tasks written, the whole thing validated by plan review agents. Everything but kicking it off.

`subtype` is a separate, freeform-ish classification with no behavior — bug, feature, chore, the way default labels work on a GitHub issue.

| type | goals | in `ready` | closes |
|---|---|---|---|
| note | never | never | `done` (addressed) or `canceled` (dismissed), with a message |
| task | never | when unblocked, under an open plan or task | `done` with the executor's message |
| plan | required to close | when goals approved, unblocked, and no direct task/plan child or first task/plan behind notes is open | `done` when every goal is achieved and no child of any type is open |

**Tasks are work to do; plans are outcomes to check.** Completing a plan's tasks is what makes its outcomes possible — verification is what confirms they're real.

**Type is authored, and changes only when you change it.** Capture creates notes; decomposition creates tasks. Promoting a note to a plan means declaring its goals and writing the type in the same edit — the tool never retypes a row on its own. It enforces two invariants and nothing else: goals live only on plans, and a task's parent is a plan or a task. A plan with no goals yet is legal — that's the mid-shaping state — and it stays out of `ready`, blocked on `no_goals`, until its goals land. And planning, when it absorbs a note, converts it into the work it calls for — a plan of its own, or a task inside the plan being shaped — so the note's context travels with the work. When several notes converge on one plan, the richest grows into the plan and the rest are absorbed: converted to its tasks where they map to steps, closed with a pointer where they don't.

```mermaid
flowchart LR
    cap(["capture"]) --> note["note"]
    dec(["decomposition"]) --> task["task"]
    note -->|"promoted by planning"| plan["plan"]
    note -->|"folded in by planning"| task
    task -->|"promoted by planning"| plan

    classDef entry fill:#00000008,stroke:#999,stroke-dasharray:3
    class cap,dec entry
```

**Plans nest, and approval authority comes from position.** A plan can contain tasks and nested plans, to any depth. The goals of the plan *you kick off* are yours to approve; every nested plan's goals are written during planning, approved in plan review, and verified by the run as it goes. Nesting a plan is a planning decision, made with you — execution reroutes by filing tasks, so it never needs a goal you haven't seen. The autonomous loop never blocks on your input.

```mermaid
flowchart TD
    plan["<b>a plan — yours</b><br/>goals approved with you<br/>context complete, tasks written"]
    plan --> t1["task"]
    plan --> sp["nested plan<br/>its own goals, plan-review approved"]
    plan --> t2["task"]

    classDef yours fill:#e8d44d22,stroke:#b89b00,stroke-width:2px
    classDef system fill:#4d9de022,stroke:#2b6cb0,stroke-dasharray:3
    class plan yours
    class t1,t2,sp system
```

**The plan you kick off is yours; everything inside it is the system's.** In every diagram in this doc, a highlighted node is a moment that involves you; everything else runs without you.

**A goal pairs an outcome with its verification.** Every goal carries both; there is no way to declare an outcome without saying how you'd confirm it. A goal states the specific reason this effort was worth human attention and agent tokens — and if that reason can't be articulated, the work isn't worth doing.

**The outcome states the ask as achieved.** The ask was to make a sandwich, so the outcome is that there is a sandwich. Restating the ask is exactly right — the only bar is that the answer can still come out no. "Edited the files" is activity, not the ask.

**The verification may be as light as the work admits.** It's how you'd confirm that outcome is actually true in reality — not that the steps ran, but that the result is there. Looking at the finished thing and confirming it is what was asked is a real check, and no less a check for being light. What doesn't count is a check that doesn't exist — an eval or test harness the plan proposes to build, or one it leans on that never actually runs. Identify the value, define the outcome, diff the world to make it happen — and verify it did.

**Context lives on the work and inherits down.** A piece of work's body, and any note, decision, or constraint attached to it, flows to every descendant — write it once where it belongs and every task under it reads it. This is what makes work self-sufficient: everything an implementor needs is in the work itself plus the repo. A handoff that has to say "also, here's something the work doesn't mention" is a failed plan. So is a plan that points at an uncommitted file for the specifics.

**One rule about roles lives in the tool; the rest is judgment.** Execution requires approved goals — a plan whose goals aren't approved never reaches `ready`. The tool checks nothing else about who does what, and the reasons differ by stage. A plan goes to a fresh session because it has to read correctly without the conversation that produced it, and you can't run that test from inside the conversation. Implementation runs in a subagent to keep its bulk out of the driving agent's context. Goal verification needs neither — running a check returns the same answer whatever is in the context around it, so the walk happens wherever it's cheapest.

## The cycle

```mermaid
flowchart LR
    capture["capture<br/>anything, zero friction"] --> plan["plan<br/>your intent → a plan"]
    plan --> execute["execute<br/>autonomous"]
    execute -->|"verification passes"| review["delivery review<br/>did it achieve your objective?"]
    review -->|"refine — normal, not failure"| plan
    review -->|"you call it good"| land["land<br/>wrap up, plan closed"]

    classDef you fill:#e8d44d22,stroke:#b89b00,stroke-width:2px
    classDef system fill:#4d9de022,stroke:#2b6cb0
    class plan,review you
    class capture,execute,land system
```

### Capture

Capture uses MCP, not the Node CLI. In a scratch project where plan 1 exists,
this files a discovery and its parent edge together:

```text
create {"title":"Long titles overflow the detail pane","type":"note","parent":1}
```

Use the actual parent ID returned by your server. Without a parent, `create`
makes an inbox note; `list` with `{"filter":{"type":["note"],"unparented":true}}`
reads that inbox. Don't run examples in your real backlog.

Anything on anyone's mind — yours or an agent's — enters as a note. A note lands under the plan it emerged from; the inbox is where the rest wait — the notes not colocated with active work. A note under a plan came out of that plan's work, so you can always tell what this plan surfaced from what was already lying around.

There's no scheduled triage. Notes get read when planning touches related work: agents search for notes about the same underlying problem and fold what they find into the understanding. The point is depth, not scope. This is not "you asked for style changes on the pricing page, and there's a captured idea about a free plan, so I'll build that too." It's that the backlog holds notes about the problem you're describing that you didn't know existed — the same failure filed twice under different words, a pattern across sessions, the underlying need behind three surface complaints. You should be able to describe something and have the agents reach a *deeper* understanding than you started with, because they read the notes you hadn't. Work isn't "fixing tickets" — it's finding the patterns and the underlying need among the notes, and purging them once a completed plan resolves them.

### Plan

Planning turns your intent into a plan, and it moves through stages — each one taking the work from fuzzier to clearer. The stages scale with the stakes: for a small fix the goal may be two lines, your approval a single word, and the plan review quick — but every stage still happens.

1. **You start it** — a prompt describing what you want, or pointing at a note to flesh out.
2. **Intent gets extracted.** However many turns it takes, the conversation moves from exploration and vibes to concrete: expectations, design, approach, implementation.
3. **Goals get dialed in.** You and the agent go back and forth until the goals state the ask you actually mean, and you approve them. This stage exists because you can't build the right thing without saying what it is, and can't be done without saying what done means — once the expected outcome is declared and its verification accepted, the delivery review at the end can't surprise you. That's not the approval doing the work; it's the result of taking the time to define the work before approving it.
4. **Plan review.** Agents *without the conversation context* attack the plan: hunting defects and ambiguities, proposing how *they* would achieve the goals step by step. What they're looking for: could a stranger ship this from the plan and the repo alone; are the outcome-steering decisions actually made; does each verification, taken literally, establish its outcome; what's ambiguous, likely to shift as the work runs, or silently assumed. Plan review is core, not optional — it's what proves the thinking landed in the plan rather than staying in the chat. The detailed checklist lives in the agents' instructions, not in this doc.
5. **The plan hardens.** The coordinating agent folds the plan reviewer's findings back in — multiple iterations are fine. You're still present, so anything that needs clarification or changes what you approved gets re-confirmed now, while the plan is cheap to change.
6. **Ready.** Goals approved — the plan is recorded and execution-ready, waiting for you to kick it off when you want. What's fixed from here is the goals: they're what you approved and what you expect, and they don't change while you're away. The plan's contents — tasks, ordering, context — can and will keep moving.

The bar for the finished plan: *could a cold agent — no visibility into this conversation or the sessions that filed the original notes — ship it from the plan and the repo alone, and achieve every goal, each verification walked against what shipped?*

**The plan settles the result, not every implementation choice.** Purpose,
boundaries, user-visible behavior and required sequencing belong in the plan.
Internal choices stay with the implementer unless the agreed result requires
one. A plan can fail both ways: too vague to say what should ship, or so detailed
that it prescribes line numbers and helper names another task will change.

**And the decisions rest on verified ground.** When planning hits an assumption about how something actually behaves — a library, a schema, a runtime — it probes the real thing right then, during planning, and bakes the finding in. A task that exists to find out whether the plan works is a sign planning isn't done; keep shaping until it is.

### Execute

Autonomous, inside the approved plan. The tasks were written during planning; the system claims and runs them. Rerouting is a response to new information: when execution genuinely learns something — a task turns out unnecessary, a new step becomes needed, two streams can run in parallel, a spike resolves which path is right — the system adapts the tasks and keeps going. A well-planned piece of work may execute exactly as written; that's success, not rigidity.

The executor reassesses notes at the start and as tasks land. Incomplete work, defects introduced by the change, and straightforward corrections within the agreed scope become tasks and get done this iteration. A note another active task will resolve is checked when that task lands; a note already resolved by subsequent work is closed with the evidence. Optional improvements and unrelated work stay as notes under the plan, with the reason they're deferred. Notes stay out of `ready`, so an empty task frontier isn't proof that their work is settled.

Routine engineering decisions belong to execution. You don't need to request a separate cleanup pass or authorize an in-scope fix again. If a note requires a change to the agreed outcome, scope, or behavior that the plan and conversation don't settle, the executor brings that decision to you while continuing independent work. A decision that could change this implementation is settled before final review, rather than tucked into a completion summary.

An executor that comes to believe a goal is wrong doesn't edit the goal — and doesn't silently obey it into wasted work, either. Execution returns to you early and explains why the goal can't be reached as written, rather than presenting finished work.

The stage ends when the plan's verification passes and the plan reads `reviewable`: every goal's verification walked against the artifact -- what's actually there, not anyone's memory of building it -- plus the project's declared executable checks green on the combined final diff. Review is configurable rather than baked into the cycle: an optional `after_task` prompt runs at each unit handoff, and an optional `after_run` prompt runs once after every target's frontier and the combined diff settle. An absent or explicitly empty hook runs no review at that checkpoint; validation still runs. A model tier left absent or explicitly empty makes that spawn inherit the executor's session model.

Notes, checks, and goal walks settle before the final review hook. A known correction isn't left for after an expensive review. Reviewers read the same revision, and the executor waits for their combined findings before editing. After fixes, it reassesses notes, reruns project checks and goal verification, and gives the prior report and fix diff to a focused recheck. A full review is repeated only when the changes invalidate its broader coverage. Other hooks rerun when fixes affect what they establish. Earlier passing evidence doesn't cover a later fix. The executor records checks and goal results, closes given tasks after the end pass, and leaves given plans open for your delivery review.

Completing every task doesn't prove the outcomes arrived — the decomposition may have drifted while rerouting. The plan's own goals are always verified against what actually shipped.

### Delivery review

Now you're looking at the finished thing: runnable, demoable, inspectable, with a summary of what changed. You judge whatever you choose to judge — the deliverable, the design, the implementation quality, the code itself. The questions underneath, neither of which is "did the agents follow the plan":

1. Even if the declared goals were achieved exactly as written — **did they achieve your objective?**
2. Now that you can see and use what you imagined — **is it actually what you wanted?**

How much ceremony it gets is up to you, and it varies by project: run it locally, cut a beta build, deploy to staging, publish a draft and circulate it, open a pull request and let reviewers in.

Delivery review's agenda is your feedback plus the notes execution explicitly deferred, with the reason for each. Routine in-scope corrections are already done. Open note-only branches don't delay it — they're deliberately separate work or decisions that don't change this implementation. A note can't hide unfinished task/plan descendants. Every item lands one of four ways:

- **Fixed on the spot** — something real, small, and mechanical, touching no goal: an unset env var, a typo'd flag. Fixed in the conversation, noted, nothing more spun up.
- **Refine** — the plan's value isn't delivered without it. It goes back through planning — sometimes one sentence of clarification, sometimes real work of extracting what you actually meant — lands as tasks or nested plans, and the next iteration executes it. A note folded in is converted into that work, context and all.
- **Defer** — real, but separate value. Moved to the inbox, linked back to this plan; doesn't block calling the plan good.
- **Dismissed** — nothing was actually wrong: a misunderstanding, user error, or not worth acting on. Closed with a line, or nothing filed at all.

Delivery review and planning are the same posture — you're present, and goals may move. What differs is what's in front of you: planning starts from intent, delivery review starts from a built thing. That's why refinement "goes back through planning": feedback that needs scope or intent clarified *is* planning, whatever stage the cycle says you're in. One rule holds the whole cycle together:

> **The goals you approved change only when you're present.** Planning and delivery review are where they get written and corrected — with you. Everywhere between, they hold still and only the path reroutes. Nested plans' goals are part of the path: they get approved and walked without you, and your plan's goals never move because of them.

Each trip through execute and delivery review is one iteration of the loop. Iterations repeat until it's right, and the plan persists across all of them — one plan for the work, not a new one per round of feedback.

### Land

You call it good and you wrap up — landing the work at whatever completion point the project's convention names: a commit, a submitted PR, a published draft. Crossing that point is always yours to trigger: no earlier approval carries forward as permission to merge, push, or publish. That endpoint is where the tool's job ends. `things` is the developer's working notebook — your inner monologue and scratch process, driveable by agents instead of just your mind and hands. It runs the loop to completion and stops there; what happens to the completed work beyond that point — team processes, merge trains, releases — is outside its boundary, and keeping that boundary is what keeps the tool focused.

Landing is short because the work already did it: discoveries were captured the moment they surfaced, and delivery review dispositioned them. A plan cannot close over open children — the tool enforces it.

## The workflow, start to finish

1. Something occurs to you — or to an agent mid-task. It's **captured** as a **note**, under the plan it emerged from or in the inbox, and everyone keeps working.
2. You decide something's worth doing. **Planning** starts: intent extracted, related notes folded in, **goals** dialed in until you **approve** them.
3. **Plan review** hardens the plan — context-free agents hunt defects until it's **ready**: goals approved, execution-ready, waiting on you.
4. You kick it off. **Execution** runs the tasks and reassesses notes as work lands. It finishes in-scope corrections, records why other work is deferred, and validates the combined final diff and every goal before its configured `after_run` prompt. Review fixes get focused rechecks.
5. **Delivery review**: now the built thing is in front of you, and you judge it against what you meant, with the plan's accumulated notes on the table. Every item is fixed on the spot, **refined** into the next **iteration**, **deferred** to the inbox, or **dismissed**.
6. Iterations repeat until you call it **good**.
7. **Land**: you put the work across the project's completion point; the plan closes — the tool won't close it over an unprocessed note.

## A notebook, not a roadmap

The database is a working notebook, not an archive: losing it should be an annoyance, not a catastrophe. Durable truth lives in the repo — code, docs, git history. Notes exist to be found when related work is read, folded into plans, and purged once a completed plan resolves them. Nothing should linger that you or the agents feel obligated to keep tending; the notebook is only as good as it is current.

The line that keeps it honest: **nothing in `things` is the only home of anything the project would die without.** Value drains out into the durable record continuously — a decision is enforced while its work is in flight, then embodied in the artifact or promoted to a doc. If something precious has sat in `things` for months, that's a promotion that didn't happen — fix the promotion, don't turn the task store into a vault.
