# Why `things` exists

## The problem

Every tool for tracking work assumes the worker remembers. You write a ticket today, pick it up tomorrow, and you carry everything that happened in between — why you chose this approach, the bug you noticed but didn't file, the step that turned out to matter. A coding agent carries none of it. It starts cold every session, with no memory of the last one and no channel to the agents working beside it.

And the work is never the flat list the tooling wants it to be. A session TODO is flat and dies when the session ends. A `plan.md` is flat and frozen the moment you save it. Real work is neither — it's a graph. Step 3 can't start until step 1 lands; step 5 exists only because of what step 2 turned up; the shape shifts as you go. You spec a clean seven-step plan, the first step lands and it's exactly right, and somewhere around step four you're off the rails — because executing the early steps taught you things the plan was written before you knew. The plan rots in flight. A flat document can't hold the dependencies and can't change shape as the work teaches you, so the agent either marches a stale plan off a cliff or throws it out and re-plans from scratch.

## The thesis

If the worker doesn't remember, the work-state can't live in the worker. Not in the conversation, not in one agent's head, not in a markdown file the next agent has to read end-to-end before it knows which 5% mattered. It has to live outside — in something queryable and structured that hands the agent exactly what's relevant to the task in front of it, and nothing else.

The conversation is disposable. The store is what persists. That store is `things`.

## The principle

**Make correct agent behavior the cheapest behavior.**

Agents don't lack ability — they lack standing and context. An agent that hits a contradiction confabulates instead of asking. An agent handed a vague ticket guesses instead of refusing. Not because it can't tell the difference, but because guessing is one step and pushing back is five.

So every feature in `things` earns its place by making the right move cost less than the wrong one — capturing the bug you just hit, halting on the contradiction, inheriting a decision someone already made, refusing work with no stated outcome. A feature that doesn't lower that cost is decoration, and it gets cut. The tool enforces structure; judgment about meaning stays with the agent. Prose conventions decay across sessions. Schemas don't.

## What that gives you

Three things a markdown file and a human issue tracker structurally can't give an agent:

- **A plan that morphs toward a fixed outcome.** A `things` plan is a graph of relations — `child_of`, `blocks`, `addresses` — not a frozen document. The outcome is the anchor: a well-scoped goal you state up front, and the one thing `things` won't let a plan skip. The *route* to it is what moves. As the work teaches you, the graph changes shape — discover a bug mid-task and one call files and links it to what you were working on; a step that turned out wrong gets superseded with a reason; a note dropped at step two steers the turn at step five. New work, issues, and observations accrete into the structure that surfaced them, instead of scattering into a chat log nobody reads again. The understanding drifts; the outcome doesn't. And `ready` re-derives what's pickable from the current graph on every call, so the agent always works the plan as it is now — toward the goal you set, by a path that adapts to what it learned.
- **Inherited context.** Pin a decision to a plan — "one table for this" — and every leaf under it, three levels down, reads that decision in the same call that hands it the work. Nobody re-explains anything. A task is never an island.
- **`done` as a gate, not a checkbox.** Work closes only after its conditions are walked against the actual artifact by fresh eyes — a separate session, never the one that did the work. That walk *is* the close message. The agent that wrote the code can't rubber-stamp it.

## What it deliberately isn't

`things` is a scratchpad, not an archive.

It holds work in motion. It's not a memory system, not a knowledge base, not where a decision lives forever. The durable record is the shipped code, the docs, and `git` — and value drains out of `things` into those continuously. A decision is enforced while its work is in flight, then it's embodied in the artifact or promoted to AGENTS.md. A note is consumed by the next triage pass. A closed ticket is purgeable.

The line that keeps it honest: **nothing in `things` is the only home of anything the project would die without.** Lose the database and you lose the in-flight window — coordination state, a few unshipped decisions, one cycle of learnings. You don't lose the project. If something precious has sat in `things` for months, that's a promotion that didn't happen — fix the promotion, don't turn the task store into a vault.
</content>
</invoke>
