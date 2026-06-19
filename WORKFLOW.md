# Working with `things`

`things` runs on a three-part cycle: **plan**, **do**, **triage**. You drive it with three sentences; the agent does the rest with the CLI. This doc is how the cycle works and the model it runs on. For the actual commands and the step-by-step procedure an agent follows, run `things prime` — it's generated from the code, so it never drifts from what the tool actually does.

## The cycle

### Plan

You describe what you want. The agent turns it into a graph of work — a parent with executable leaves, each carrying an outcome and the conditions that say it's done — and files the whole tree in one transaction. Then a *separate* agent reviews the plan before you commit to it, so the spec is sound before any code gets written.

Planning is the `observed → planned` transition, at any size. Declaring the outcome *is* the planning step. If an outcome isn't worth articulating, the work isn't worth doing.

### Do

The agent runs the loop on its own: ask `things ready` for the next actionable leaf, read its full context — the leaf's body plus every decision inherited from its ancestors — do the work, hand the result to fresh eyes, close it, repeat. It pulls you in only when it has to: a blocker outside the plan, an ambiguous spec, or a condition only you can sign off.

The route morphs as it goes. Discover a bug, file it and link it. Learn that a step was wrong, supersede it. The graph changes shape under the agent, and `ready` always reflects the current shape — so the next pick is against the plan as it is now, not as it was authored.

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

**Edges are the graph.** They're real structure the tool reads, not prose an agent has to infer:

- `child_of` — decomposition. A parent's body and comments inherit down to every child. This is what makes a plan a plan.
- `blocks` — sequencing. A leaf with an unfinished blocker isn't pickable.
- `addresses` — motivation. Links the work that fixes something to the thing that motivated it.
- `supersedes`, `duplicate_of`, `relates_to`, `contributes_to` — replacement, dedup, tangential links, and grouping toward a milestone or release.

`ready` is the payoff. It's not a stored flag — it's a query for work that's `planned` or `active`, has no unfinished blocker, and has no open children. Narrow it to a workstream with `ready --scope <id>`. If `things ready` shows something, you can start it.

## Keeping the graph truthful

The morphing plan only works if someone gardens it. The graph picks up cruft as it goes — work that diverged, observations that never grew into anything, comments that have served their purpose. Left alone, `ready` starts surfacing zombies and the queue stops telling the truth.

That's triage's job. Supersede or cancel the work that's dead, with a reason. Drain comments into the artifact or a doc once they've done their steering. Promote a decision that proved project-wide into AGENTS.md, then let the ticket close. The graph stays trustworthy because you prune it, not because it prunes itself.

## The human surface is small

The point of the cycle is that the agent stays inside it without you holding its hand. Three things legitimately pull you back in:

- A **blocker outside the plan** — something the agent can't resolve from the work in front of it.
- An **ambiguous spec** — the agent should halt and ask, not guess. Guessing is the failure the whole tool is built to make expensive.
- A **condition only you can check** — taste, or an explicit approval. That halts verification and engages you; approval is part of closing the work, not a separate gate.

Everything else the agent carries on its own — and the conversation it carries it in is disposable, because the state that matters is in `things`.
