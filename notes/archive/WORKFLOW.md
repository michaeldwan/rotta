# things — the workflow

This is the methodology `things` exists to support. The tool's surface — types, edges, verbs, queues — exists to make this workflow cheap and unambiguous. If a part of the tool doesn't serve this workflow, it's vestigial. If a part of this workflow can't be expressed in the tool, that's a gap to close.

DESIGN.md describes *what the tool is*. This document describes *how to work with it*.

---

## The premise

An agent is invoked. It has a bounded session, no memory of prior sessions, no channel to peers working in parallel or before. The user is often absent — and every turn that needs to pull them in is a small failure. The agent will be replaced, sometimes mid-thought, by another agent that inherits no context. State the next agent needs must be outside the conversation.

This is the constraint that shapes everything. Most workflow tools assume the worker remembers. Agents don't. So workflow can't live in any one agent's head, in chat history, or in markdown that the next agent would have to read all of before knowing which 5% mattered. Context is expensive; protecting it is a first-order concern. The substrate must be queryable, structured, and able to surface exactly what's relevant — not an open-ended pile the next agent has to ingest defensively.

That substrate is `things`. The conversation is ephemeral. The system is permanent. Workflow lives in the system.

## The rails frame

The opinion: `things` is rails, not a task tracker.

A task tracker stores work. The worker is responsible for deciding what to do, when, why, in what order, and whether it's done. The tool is passive — a database with status fields.

Rails are different. A car needs propulsion *and* steering *and* continual perception to avoid crashing — and it can still crash at low speeds if any of those fail. Rails only require propulsion; the track absorbs steering and the only real failure mode is exceeding the safe speed on a turn. Agents are compounding propulsion — fast, tireless, and increasingly capable. What they lack, and what the substrate has to supply, is the steering and the perception. The track makes the speed safe.

For agents this matters more than for humans. A human reading a backlog has the intuition to ignore stale entries, sense vibe-shifts in priority, and notice when "this list doesn't feel right." An agent will faithfully execute whatever the queue surfaces. If the queue is wrong, the work is wrong. The system has to be ruthless about correctness, because the workers won't second-guess it.

Three corollaries:

1. **There must be only one way to do anything, and it must be the natural convergence — no steering required.** If two agents in the same project derive different shapes for the same kind of work, that's a tool failure. The structure must be so obvious that the right move is the path of least resistance, not a discipline anyone has to remember to apply.
2. **Coordination through observable state, not messages.** Agents can't DM each other. They read state, act, write back. If "who's working on what" or "what needs a human" can't be answered by querying, the system has a gap.
3. **Capture cost must be as low as the medium allows.** Capture must be cheap enough that the cost is below the value of the thought being captured. The current shell-side reality means JSON-on-the-command-line with quoting and escaping — and the alternatives (many flags for large markdown payloads, prose-style invocation) are worse. Heredocs are the least-bad option until agent harnesses support native tool calls (MCP, plugins) that bypass the shell entirely. The discipline isn't "avoid heredocs" — it's "every cost not inherent to the medium is a bug, and the inherent cost should keep falling as native interfaces mature."

## Iterate, don't decompose

There are two ways to build a complex thing.

The first: figure out what the final thing needs to be, decompose it into components, build each component, assemble them at the end. Wheels, doors, frame, engine, gearbox, seats. None is useful on its own. The car exists only at assembly. If the vision was wrong, none of the components recombine into the right answer — you're stuck with a pile of ingredients.

The second: build something that works, then make it better. Scooter, bicycle, motorcycle, car. Each step is functional. Each ships value. Each lets you learn before deciding what the next step looks like. The car is the same destination, but you don't bet the project on having gotten the vision right at the start. And the path from car to rocket is just more iteration, not starting over.

Agentic work is biased toward the first approach. A plan that decomposes into five thorough steps is satisfying to author and easy to review. The trouble is that step 1 isn't useful until step 5 lands, by which point the team has often learned that step 3 should have been different, and the work between is wasted. The plan rots in flight.

The discipline `things` exists to support is the second approach. Plans should decompose into successive *working versions*, not into ingredients. The right question for any step in a plan is: "if we ship this step and stop here, is the project meaningfully better than before?" If the answer is no, the step is a decomposed ingredient, not an iteration. Rework the plan.

This is the harder discipline because it asks the planner to be honest about the smallest version that ships value, even when the full vision is exciting. It also affects every layer of the system: how plans are authored, what plan-review checks for, how meta-plans get sequenced, and how the tool itself evolves. This is true both for `things` (built with `things`) and for every other project that uses `things` to organize its work — the principle is the methodology, not a one-off rule for the substrate's own development. Every change should leave the project strictly better than it was, not "halfway to a future improvement."

A related caution: under-decomposition is real, but *over-decomposition* is the more common failure. A plan that splits a single coherent change into "migration / structs / repository / controller / view / wiring" tasks creates artificial dependencies, suppresses the implementer's judgment about what to bundle, and turns a one-PR change into six paperwork items. A useful heuristic: one task ≈ one commit, one plan (or subplan with `child_of`) ≈ one PR/branch. But this is a heuristic, not a rule — if the implementer can ship several small things in one coherent pass, that's often the right call. The planner's job is to make the *shape* of the work obvious; the executor decides the *grouping*.

## The seven stages

Work moves through seven distinct modes. Each is a real activity an agent (or human) does. Each has a moment where it's the right thing to be doing, and the system provides a verb for it.

### 1. Capture

Something surfaces during work — a question, a decision being made, an observation, friction, a win, a half-formed idea. Capture is the act of getting it out of the agent's head and into the system, fast, before the thought is lost.

Three flavors, each a distinct intent:

- **`comment`** — running commentary attached to a thing. "FYI this approach worked," "heads up, I noticed X," "the third time I've hit this." Open, accretive, the conversational layer over work.
- **`ask`** — a question that needs an answer. Has lifecycle (open → answered).
- **`decide`** — a permanent record of a call that was made. Terminal at creation.

All three are stored as `type=note` with subtype `comment | question | decision`. The three verbs are the direction; today the underlying primitive exists and capture happens via `things new --type note ...`, which is too heavy. Cheap verbs are the most immediate workflow improvement on the roadmap.

Capture must be *cheap*. One short command. No JSON, no decisions about subtype unless the agent wants to be precise. If capture costs more than the thought is worth, agents stop capturing and the signal is lost forever — and they fall back to private workflows in chat or markdown, which fragments the substrate. (This project lived with that fragmentation in the form of a `JOURNAL.md` file precisely because cheap capture wasn't yet in the tool. Closing that gap retires the file.)

Capture is *not* the same as clarify (stage 2). The point of capture is to externalize without thinking; the point of clarify is to decide what it is. If something is clearly a bug or a feature idea when the agent hits it, filing the issue directly is fine — that just compresses capture and clarify into one move. The default for ambiguous or noisy observations should be the cheap-capture path, with clarify handling the sort later. Always-file-an-issue is too much friction; never-file-an-issue loses too much signal. The rule of thumb: if you can name it precisely in one short sentence, file it; otherwise, capture and let triage decide.

### 2. Clarify

The triage step. Open observations and ideas pile up. Someone (agent or human) goes through them and decides: noise, signal, or already covered.

- **Noise** → close the comment with a message saying why.
- **Already covered** → link to the existing issue/plan, close.
- **Signal worth tracking** → file an `issue` with the observation as evidence, link the original comment to it, close the comment.
- **Signal that's already actionable** → file a `task` directly, link, close.

Clarify is also where shape decisions happen. Is this a bug (file an `issue`)? A feature idea (file an `issue`, possibly with a tag)? Work that's obvious and small (file a `task`)? Work that needs design (file a `plan`)?

Clarify happens on its own cadence — typically when the open-observations queue gets full enough to warrant a pass, not after every capture.

### 3. Plan

For anything non-trivial, the work needs design before it can be executed. Planning is the act of shaping the work: what's the scope, what are the unknowns, what are the dependencies, what does done look like — and, applying the iterate-don't-decompose discipline, what's the smallest version that ships value.

Planning is real work. A session whose output is "the plan is sharper and one major unknown got surfaced" is a successful session. The system should not penalize that session by making it look like nothing happened. Equally: planning and building rarely belong in the same session. A plan that just got authored should land, be reviewed, possibly rest, and then be picked up — usually by a fresh agent with no attachment to the planner's reasoning. The exception is the small obvious case where the context is already loaded and the change is trivial; that exception should be the rare one, justified explicitly, not the default.

A plan is more than its body. The body holds the framing, but the *full* plan also includes its inbound links (which issues it addresses, which prior plans it relates to), its decomposition into child tasks or subplans (the successive working versions), its accumulated `decide` and `ask` notes, and its success criteria. All of that surfaces in `show`; the reader sees the whole picture.

A good plan answers — in its body, in its children, or in its linked context — these questions:
- What problem does this solve, and what's the evidence? (Often via inbound `addresses` from one or more issues.)
- What's the smallest first version that ships and is useful?
- What are the successive versions after that, each working on its own?
- What's known to be unknown? (Captured as `ask` notes on the plan.)
- What did we decide and why? (Captured as `decide` notes.)
- What did we reject and why? (The most valuable for the next reader and the easiest to omit.)
- **What does success look like, concretely?** Acceptance criteria the implementer can self-check against. "Can sign in without 500. Incorrect credentials rejected with 422. Existing sessions unaffected." Whatever a human reviewer would check before saying "shipped" is what the plan should spell out. Without this, the implementer doesn't know when they're done, and Close becomes guesswork.

Plans get reviewed. A separate agent invoked via the plan-review skill — deliberately blind to the author's reasoning — gives a reality check from the standpoint of "could I execute this correctly without asking questions?" It looks for clarity, completeness, surfaceable unknown unknowns, iteration discipline, and the presence of usable success criteria. Findings come back as comments on the plan. The author addresses them, argues with them, or accepts them as known constraints.

The output of planning is a plan whose first step another agent could pick up and ship in one session, with the next step waiting for what's learned. If the agent would need to ask questions, or if the first step doesn't ship value on its own, or if there's no way to verify success, the plan isn't done.

### 4. Pick

The agent needs to know what to work on. Not "what could I work on" — "what should I work on right now."

The system provides `ready` — a filtered list of work that is actually pickable. The discipline behind `ready` is that it should be an *answer*, not a hint. Anything visible in it should be genuinely pickable right now; anything that shouldn't be picked should be invisible. The picker trusts the queue; second-guessing it is signal for the Reflect stage, not for the picker.

To be in `ready`, a thing must be `open` (not yet claimed; `active` means someone else has it), with a non-empty body, with no unfinished `blocks` predecessor. Today that's roughly what `ready` returns. The known gaps — addressed issues, duplicates, superseded items, things awaiting an answer to a blocking question — are all places where the queue currently surfaces work that isn't truly pickable. Closing those gaps is the most direct path to a trustworthy queue.

When an agent picks a thing, they get more than the thing's body. `things show <id>` returns the full hydrated context: status, properties, edges, and inherited context from the chain of parents above it. The graph carries context downward by design — a leaf sees the framing from every parent up to the root, regardless of whether those parents are plans or other tasks. This is intentional and load-bearing: the agent doesn't have to opt in to context, doesn't have to walk the graph manually, doesn't have to remember to look up. The system supplies what the picker needs at pick time.

### 5. Do

The agent executes. They move the thing to `active`, claiming it. They work — *until complete*, not until interrupted. "Complete" means the success criteria from the plan are met and the agent has verified that themselves. Best case: the human hears about it only after the work is done *and* checked.

Mid-flight they capture (stage 1) — questions surface, decisions get made, observations accrue. These attach to the thing being worked on, so the work and its commentary stay together in the audit log. If discovery during execution changes the scope or surfaces a real blocker (a question that needs human input, an unknown the plan didn't anticipate), the agent doesn't just stop — they `ask` or file an issue, surface the blocker explicitly, and the system reflects the new state. The next agent (or the human) picks up from there.

Verification is part of execution, not a separate ceremony. The plan's success criteria are the checklist. The agent runs through them before declaring `verified` or `done`. If a step isn't checkable, that's a plan bug, not an execution shortcut. Custom verification rituals (run a code review, run a specific test suite, run a linter, check a specific dashboard) should be expressible as workflow hooks injected at this stage rather than being remembered or re-prompted every session — see the frontier section.

Discovery during execution is the rule, not the exception. The system must absorb it without breaking flow.

### 6. Close

The work is complete and self-verified. Now the loop has to close.

- The thing moves to `done` directly, or to `verified` ("awaiting human verification" — the state name is a known wart; see Frontier) when human sign-off is wanted before the work is fully landed.
- A message is required at terminal status — the *why* of completion, not just the *what*. This is enforced by the tool.
- Anything the work *addresses* should close too. If a plan addressed an issue, the issue is now resolved — leaving it open creates an orphan that pollutes future queues. Today this is convention the agent must remember; the committed direction is for the tool to surface the connected motivation at close-time so the agent confirms it rather than remembers it. (Automatic cascade is intentionally not the direction — the agent should explicitly close each side, because sometimes the addressed issue has scope the implementation didn't fully cover.)
- Comments and decisions made during execution remain attached, preserving the story for the next agent.

Close is not just "set status=done." It's the act of *closing the loop* — ensuring the original motivation is now addressed, no orphan issues remain, the audit trail is intact.

### 7. Reflect

Priority decays. What seemed critical six weeks ago may be irrelevant now. What seemed nice-to-have may be the highest-leverage thing today. The system has to support re-evaluation, not just execution.

The model: **decay is automatic; activity resets the clock; Reflect is the explicit pass that happens atop that.** Every thing carries an implicit freshness signal that ages without intervention. Any meaningful touch — a `comment`, a status change, a new linked `ask`, even a re-affirmation — resets the clock. Things that keep getting mentioned stay loud because the system never lets them quiet down (squeaky-wheel by emergence, not by manual flagging). Things that haven't been touched in a long time fade automatically; if they still matter, someone will eventually notice them missing and re-affirm. If nobody notices, that's signal that they didn't matter.

Reflect, the explicit act, is when a human or agent steps back, looks at what `ready` is currently surfacing (and what's silently faded), and pushes strategic context *into* the queue — re-affirming what's still important, pruning what's no longer relevant, raising new threads that should be in the foreground. Reflect is the periodic pass; decay and re-affirmation are continuous.

This is the stage most under-served by every task tool I've seen, this one included. Today priority is a static property set at file time; there is no decay, no re-affirmation cycle, no "things deprioritized this week" view. A first-class Reflect surface — and the automatic decay layer under it — is the longest-horizon item on the roadmap and probably the most experimental. It's research-shaped, not implementation-shaped.

## The primitives

The workflow runs on a small set of typed objects and edges. DESIGN.md has the full spec; this is the workflow-relevant summary.

**Types:**

- **`issue`** — a report, motivation, evidence. The "why." Persists as audit trail even after the work that addressed it ships. Subtypes are likely to grow (e.g. `bug | feature | chore`); not committed yet.
- **`plan`** — a parent that organizes work and inherits context to descendants. Holds the design. Subtypes are likely to grow (e.g. `roadmap | design | implementation | experiment`); not committed yet.
- **`task`** — a unit of work. Most often a leaf, but can also be a parent of subtasks when a single coherent piece of work needs to be broken down without justifying a full plan around it.
- **`note`** — a sidebar attached to other things. Subtype: `comment` / `question` / `decision`, captured via the three verbs.

**Edges:**

- **`child_of`** — composition. A is part of plan B.
- **`blocks`** — sequencing. A must land before B.
- **`addresses`** — motivation. Plan A addresses issue B. A is the implementation; B is the evidence trail.
- **`supersedes`** — replacement. A is the v2 that replaces B.
- **`duplicate_of`** — deduplication. A is the same as B; B is the canonical.
- **`relates_to`** — tangential discoverability. No structural implication.

**States:**

`open → active → verified → done` (or `canceled`). `active` means a worker has claimed it and is executing. `verified` is "the doer believes it's done and is awaiting human verification" — the state name is a known wart (the past participle should mean "has been verified"); a better name like `awaiting_verification` is on the frontier list. `done` means landed, no longer in flight.

**Effective status** is derived from raw status plus the edge graph. Today: `blocked` (has unfinished `blocks` predecessor), `unscoped` (open with empty body), or it mirrors raw status. The committed direction adds `addressed` (has open implementation via `addresses`), `awaiting_answer` (has open `ask`), `duplicate`, and `superseded` — each closing a current gap where `ready` surfaces work that shouldn't be picked.

## Strengths to protect

Before discussing what's still being figured out, a short inventory of what the tool already gets right. These are load-bearing wins, demonstrated through a week-plus of daily dogfooding. Any future refactor must preserve them.

- **Inherited context down the tree.** A leaf task automatically carries the framing of its plan and meta-plan. The agent doesn't have to ask for context; the system supplies it. This is one of the most-cited wins in the project's own dogfooding history.
- **Structured `show` with field projection.** Default `show` returns everything known about a thing — body, properties, edges, inherited context. `--fields` slims it down rather than asking the caller to opt into expansions. The right output, with escape valves for when less is wanted.
- **The graph is queryable.** Edges aren't decorative; they're indexable. "What addresses this issue?", "what does this plan organize?", "what blocks that task?" — all one query.
- **`prime` is auto-injected.** Plugins for Claude Code and OpenCode inject `things prime` into the agent's context on session start and after compaction. Workflow context is always present without any agent action.
- **No `init` step.** Walk into any repo, type `things ready`, get relevant work. The whole "first you must set up project tracking" friction that kills lightweight capture in every other system is absent here.
- **Cross-machine sync.** A single database per user, syncable across machines, holds everything across all projects. The same workflow rails follow the user.
- **Audit log as conversation across time.** Every state change, every edge, every note is captured. The reader of `things log <id>` sees the full history without anyone having to manually write it up.
- **Read-only TUI alongside JSON CLI.** Agents work in JSON; humans get a Bubble Tea UI without that being a separate codebase or a separate substrate. Same data, two surfaces.

## Scope and "where things live"

The hardest unresolved question.

`things` is designed to work from anywhere. A single database per user (syncable across machines) holds everything the user touches across all projects. Queries resolve "what's relevant" at runtime based on context — current directory, git remote, worktree, explicit scope filter. There's no `things init` step in a repo. You walk in, type `things ready`, and the right work surfaces.

This is load-bearing. Most task systems require a project to be explicitly created and linked back to before you can work in it — and typically also require littering the repo with configs or a markdown database. That breaks the moment you want to use the tool for personal work in a shared or public repo where you don't own the conventions. It also kills exactly the lightweight capture this workflow depends on: you hit something interesting while passing through a repo, and the cost of filing it is "first, set up project tracking." So you don't file it. `things` keeps its state in the user's database, scoped by automatically-captured context (cwd, git remote, worktree), with no required artifact in the repo itself.

The unresolved tension isn't actually about comments specifically — it's about *every* type. Any thing (issue, plan, task, note) is allowed to have no parent. So the real question is: when an agent files something with no obvious target above it, what holds it together with the rest of that scope's work? Today, scope is a property tagged onto each thing, and queries filter by it; there's no first-class "thing-that-represents-this-project." The friction shows up most at the comment level because that's where the volume is, but it applies to a parentless issue or plan too.

Several candidate shapes, none yet committed:

- **No floating; everything must attach.** The act of wanting to file something at "the project level" is a smell — file a roadmap or charter thing first, then attach to it. Strong rails, but expensive when no obvious target exists.
- **Floating allowed, scope tag carries it.** Allow parentless things; scope property is the connective tissue. Triage surfaces "homeless" items for attachment. Cheap capture, but homeless items accumulate.
- **Implicit project anchor.** Every scope has an implicit root thing (a `plan` with a known role, or a new `type=project`). Parentless things in that scope attach to it; if it doesn't exist, the first one creates it. No init step, always attached.
- **Scope-as-first-class.** Scopes become real things with ids. Charter, conventions, project-level notes all live on them. Most opinionated shape.

The choice here also shapes how dynamic `prime` works (composing base content with scope-specific content), how `things` behaves across projects, and how the "campground rules" for any particular project get authored and discovered.

This is the next major design work. It is intentionally not resolved in this document.

## Principles

The opinions that flow from the rails frame. These are load-bearing — if a design choice violates one, the choice is suspect.

1. **The conversation is ephemeral. The system is permanent.** Workflow lives in the system, not in agents' heads or chat history.
2. **Iterate, don't decompose.** Plans decompose into successive working versions, not into ingredients. Each step ships value on its own. Each ship is a chance to learn before deciding the next step. Decomposed-ingredient plans rot in flight.
3. **Capture costs as little as the medium allows.** Every verb that involves writing-down must be cheap enough that the cost is below the value of the thought being captured. The current medium imposes some unavoidable cost (shell escaping, JSON quoting); the system's job is to never add more than the medium requires, and to keep lowering it as native interfaces mature.
4. **The queue is opinionated.** `ready` is an answer, not a hint. Anything visible in it is genuinely actionable. Hide everything else.
5. **Edges are workflow verbs, not metadata.** `addresses`, `blocks`, `supersedes`, `duplicate_of` change what surfaces and what's pickable. The graph *is* the protocol.
6. **Status changes are claims.** Moving a thing to `active` claims it. Moving to `verified` requests confirmation. Moving to `done` requires a message. Each transition is a workflow event with consequences.
7. **Inherited context carries downward by default.** A leaf sees the framing from every parent up to the root, regardless of whether those parents are plans or other tasks. The agent doesn't have to opt in to context — the system supplies it. Load-bearing existing strength.
8. **The audit log is the conversation across time.** What the chat thread is to one session, `things log <id>` is to the project. Decisions, comments, status changes — all queryable, all immutable, all attached to the things they pertain to.
9. **Planning is work, and almost never belongs in the same session as building.** A session whose output is a sharper plan is a successful session. A fresh agent should pick up the resulting plan and execute — that separation is what catches the unknown unknowns the original author had blind spots to. The exception is the small obvious case where context is already loaded.
10. **Work runs to verification, not to interruption.** The agent's done state is "success criteria met and self-checked," not "I stopped working on it." Plans must spell out the criteria; the implementer holds the checklist.
11. **Activity is signal; priority decays without it.** Touching a thing resets its freshness clock; ignoring it lets the clock run. Squeaky-wheel emerges from accumulated activity, not from manually-set priority levels. Filed-once-and-forgotten is the failure mode; the system has to make ignored work fade automatically.
12. **No workarounds in agent memory.** If agents need to remember a convention to make the workflow work, that's a tool gap. Fix the tool. Don't codify the workaround.

## What's still being figured out

Frontiers where the design is not yet committed. These are where the current design work is concentrated.

- **Scope and project-level capture** — see "Scope and where things live" above. The most foundational of the open questions.
- **Continuous re-prioritization mechanics** — what does Reflect actually look like in the tool? Automatic decay clocks, activity-resets-clock, squeaky-wheel-by-emergence, "strategic focus" as a re-ranking input, confidence gradients on plans. The shape of `prioritize` as a verb sits atop the decay primitive, not in place of it.
- **Collaborative planning surface (the painful one)** — what does the Plan stage look like as a first-class experience? Plan-review as a verb that invokes a blind subagent, captures findings as comments, surfaces maturity. And, viscerally needed: a PR-review-style UI where a human can read a plan, leave inline comments at specific points, submit them as a batch, and have the agent address them — instead of the current pattern of typing long reviews into a terminal scrollback and hoping nothing is lost. This applies to humans reviewing agent plans and to agents reviewing each other.
- **The "needs human" surface, evolving into an action queue** — verified work and answered questions awaiting confirmation share an audience. A `confirm` verb is the immediate cheap win. The bigger shape is a real action queue: desktop notifications on the user's machine when something needs their attention, with a click-through that takes them directly to the context, so they're requested-into-the-loop rather than having to go looking. Scope creep, but the right destination.
- **Custom workflow hooks at lifecycle moments** — every project (and every user) has rituals that should fire at specific stages: "run code review before declaring complete," "run linter before verifying," "run test suite + check coverage before close," "post to Slack when a plan ships." Today these get repeated as prompt instructions every session, which is exactly the kind of agent-memory workaround the rails frame rejects. They should be expressible as hooks registered against stages or transitions, injected automatically by the system, no per-session re-prompting.
- **Synthesis** — `log` is chronological and flat. For a thing with many comments accumulated across sessions, an agent reading the raw log loses the forest for the trees. Synthesis (probably an agent action, but supported by the data shape) needs to be possible. The journal compaction that produced `JOURNAL_DIGEST.md` is exactly this problem at one level up — and proves the value, since the digest is what made the journal usable again.
- **Issue and plan subtypes** — note has `comment / question / decision`. Issue probably wants something like `bug / feature / chore`. Plan probably wants something like `roadmap / design / implementation / experiment`. Subtype-as-verb extends past notes.
- **State naming: `verified`** — the past participle reads as "has been verified," but the state means "awaiting verification." A rename (e.g. `awaiting_verification`, `to_verify`) would remove a real source of confusion. Trivial, but a wart worth tracking.

This document will evolve as these get answered. It is the north star, but the star is still being charted.
