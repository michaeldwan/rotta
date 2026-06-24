# Working with `things`

`things` runs on a three-part cycle: **plan**, **do**, **triage**. You drive it with three sentences; the agent does the rest with the CLI. This doc is how the cycle works and the model it runs on. For the actual commands and the step-by-step procedure an agent follows, run `things prime` — its text is hand-written, but coupling tests (`TestPrimeTopicsConsistent`, `TestPrimeHeaderCoversCLICommands`) hold it to the code, so it never drifts from what the tool actually does.

## The cycle

### Plan

You describe what you want. The agent turns it into a graph of work — a parent with executable leaves, each carrying an outcome and the conditions that say it's done — and files the whole tree in one transaction. Then a *separate* agent reviews the plan before you commit to it. The bar isn't "is this a good idea" — it's: *could a cold agent ship every leaf from the repo and the graph alone, with none of this planning conversation?* External context that's durable and reachable — the codebase, AGENTS.md, `things prime` — is fair game; context that exists only in the planner's head or the chat about to be discarded is the failure. That review is what proves the frontloaded thinking actually landed in the store, and it fixes the plan before any code is written rather than discovering the gap three leaves deep.

Planning is the `observed → planned` transition, at any size. It fixes a *target* — the outcome (the end state, the value the work delivers, stated as something true of the finished world) and the conditions that test it — and a *first path*: the decomposition that's your best current route there. Declaring the outcome *is* the planning step; if an outcome isn't worth articulating, the work isn't worth doing. The discipline in one line: identify the value, define the outcome, diff the world to make it happen.

### Do

The agent runs the loop on its own: ask `things ready` for the next actionable leaf, read its full context — the leaf's body plus every decision inherited from its ancestors — do the work, hand the result to fresh eyes who walk its conditions, close it, repeat, until the plan's own outcome is met. What fresh eyes grade is the outcome, not the route it took to get there — so the path can reroute as much as the work demands and the bar never moves. It pulls you in only when it has to: a blocker outside the plan, an ambiguous spec, or a condition only you can sign off.

The path is free to reroute as it goes. Discover a bug, file it and link it. Learn that a step was wrong, supersede it. Learn something that doesn't change the spec but the next doer needs to know — *append a comment*, don't edit the body. You add notes as you go without touching the outcome, so context grows while the spec stays accurate, and it inherits down the graph to whoever picks up next. The graph changes shape under the agent, and `ready` always reflects the current shape — so the next pick is against the plan as it is now, not as it was authored.

One thing rerouting can't be allowed to lose: a plan that rerouted freely can have every leaf green and still not deliver its outcome, because the decomposition drifted out from under it. Closing a plan walks the *plan's* conditions against what actually shipped, not just the sum of its leaves — and triage re-checks that the live leaf set still covers the outcome. Leaf-green is necessary, not sufficient.

### Triage

When you've got a minute, you process the pile. New observations become planned work or get dropped. Submitted work gets accepted or sent back. Comments get drained to their durable home. Diverged work gets canceled, superseded, or relinked. Then it's back to planning.

Triage is the only phase bounded by your attention. Plan and do scale with agent throughput; triage is where a human sets direction and keeps the graph honest. The trigger is your presence, not a calendar — there's no sprint metronome. And a session is planning *or* working, never both: the two want different states of mind, and blurring them is how plans get edited mid-execution and execution starts re-planning.

## The model you're working with

Two nouns.

- **Work** — the thing to be done. It carries a status, an outcome, optional conditions, and edges to other work.
- **Comment** — a note: context, a decision, or a process observation. Captured in one call, attached to a piece of work, and inherited down to every descendant. A comment is complete the moment it's written — no status, never picked up.

Everything else is one of those two. Issues, plans, tasks, and questions are all just work; a `subtype` label (`bug`, `idea`, …) is a reading aid with no behavior behind it. Behavior comes from status and edges, never from a type.

**Status carries the progression:**

```
observed → planned → active → submitted → done
                                        ↘ canceled
```

`observed` is a noticing, no commitment. `planned` means an outcome is declared. `active` is claimed and in flight. `submitted` is the doer saying it's complete. `done` is fresh eyes accepting it against the conditions. `canceled` is the decision not to ship.

Two gates, and only two, are enforced by the tool: a non-empty **outcome** to leave `observed`, and a **message** on any terminal close. The outcome gate keeps half-baked work out of `ready`. The message gate makes every close carry its reason. Everything else — who moves what, whether an outcome is any good — is judgment, and it lives in the skills, not the schema.

**The target is fixed; the path is free to reroute.** This is the move the whole tool is built around. The outcome and its conditions are set at planning and held still; the path to them — the leaves, their order, the route — is free to reroute as execution teaches you. That's the normal mode of work. Changing the target is something else: re-planning, a deliberate return to the planning posture, never a quiet edit mid-execution to make the goal match whatever got built. Verification grades the fixed target — the conditions against the artifact, not the route that reached it. That's what lets the path move freely without the work ever losing its point.

**Edges are the graph.** They're real structure the tool reads, not prose an agent has to infer:

- `child_of` — decomposition. A parent's body and comments inherit down to every child. This is what makes a plan a plan.
- `blocks` — sequencing. A leaf with an unfinished blocker isn't pickable.
- `addresses` — motivation. Links the work that fixes something to the thing that motivated it.
- `supersedes`, `duplicate_of`, `relates_to`, `contributes_to` — replacement, dedup, tangential links, and grouping toward a milestone or release.

`ready` is the payoff. It's not a stored flag — it's a query for work that's `planned`, has no unfinished blocker, and has no open children. Bare `things ready` is the all-work frontier. Pass one or more positional targets — `things ready <id> [<id>...]` — to ask "what can I do now to get these done": ready returns the frontier of the targets' combined *completion closure* — each target plus its `child_of` descendants plus the unfinished `blocks` prerequisites that gate them (and those prerequisites' own decomposition), stopping at terminal nodes. So a blocker outside a target's child subtree still surfaces, which descendant-only scoping would miss. Multiple targets union their closures. If `things ready` shows something, you can start it. Setting a thing `active` (picking it up) takes it out of `ready` — it's in-flight, not pickable — so a paused active thing is found via `list --filter '{"status":["active"]}'`, not `ready`.

## Keeping the graph truthful

A plan that reroutes only works if someone gardens it. The graph picks up cruft as it goes — work that diverged, observations that never grew into anything, comments that have served their purpose. Left alone, `ready` starts surfacing zombies and the queue stops telling the truth.

That's triage's job. Supersede or cancel the work that's dead, with a reason. Drain comments into the artifact or a doc once they've done their steering. Promote a decision that proved project-wide into AGENTS.md, then let the ticket close. The graph stays trustworthy because you prune it, not because it prunes itself.

## The human surface is small

The point of the cycle is that the agent stays inside it without you holding its hand. Three things legitimately pull you back in:

- A **blocker outside the plan** — something the agent can't resolve from the work in front of it.
- An **ambiguous spec** — the agent should halt and ask, not guess. Guessing is the failure the whole tool is built to make expensive.
- A **condition only you can check** — taste, or an explicit approval. That halts verification and engages you; approval is part of closing the work, not a separate gate.

Everything else the agent carries on its own — and the conversation it carries it in is disposable, because the state that matters is in `things`.
