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

So every feature in `things` earns its place by making the right move cost less than the wrong one — capturing the bug you just hit, halting on the contradiction, inheriting a decision someone already made, refusing work with no declared goal. A feature that doesn't lower that cost is decoration, and it gets cut. The tool enforces structure; judgment about meaning stays with the agent. Prose conventions decay across sessions. Schemas don't.

## What that gives you

Three things a markdown file and a human issue tracker structurally can't give an agent:

- **A plan that can reroute toward a fixed outcome — because you verify the outcome, not the implementation.** A `things` plan is a graph of relations — `child_of`, `blocks`, `supersedes` — not a frozen document. Planning fixes a target — one or more goals, each an outcome (the end state, the value, stated up front) fused to the verification that tests it — and a first path to reach it. From there the target holds still and the path is free to reroute as the work teaches you: discover a bug mid-task and one call files and links it; a step that turned out wrong gets superseded with a reason; a note *appended* at step two — not an edit to the spec — steers step five. The agent narrates by appending, never by rewriting a goal, so context builds up around the work instead of scattering into a chat log, and the anchor stays exactly as stated and reviewed.

  Rerouting is the normal mode of work, not a deviation. What never happens is a quiet edit to the target to make the goal match whatever got built — that's re-planning, a deliberate act, not drift. The understanding drifts; the outcome doesn't. And because the target is fixed and falsifiable, the path can reroute freely without the plan ever becoming a random walk — there's always a fixed thing it reroutes toward, and that's what `ready` reflects and what verification checks.
- **Inherited context.** Pin a decision to a plan — "one table for this" — and every leaf under it, three levels down, reads that decision in the same call that hands it the work. Nobody re-explains anything. A task is never an island. This is what makes frontloading pay off: the thinking you put into the plan gets re-delivered to every doer without restatement, instead of decaying on the first handoff the way a flat `plan.md` does the moment someone has to re-read the whole thing to find the 5% that matters.
- **Independent review bookends the work — on the spec and on the result.** Before impl, a separate agent checks the plan is self-contained: could a cold agent ship every leaf from the repo and the graph alone, with none of the planning conversation? That pass is the test of the thesis above — it *proves the frontloaded thinking actually landed in the store* instead of staying in the chat that's about to be discarded. If anything load-bearing is still in someone's head, the plan fails and gets fixed before any code is written; once it holds, that same reviewer stamps each leaf's goals `approved` — fresh eyes for a leaf's goals, the human in conversation for the plan's own goals, the one bar a subagent can't stand in for. After impl, fresh eyes walk each goal's verification against the actual artifact and stamp it `achieved` or `unmet` — they grade the outcome, never the steps. Same rule both ends: the author can't sign off their own work, because the author is the one person who can't see what they left unsaid.

## What it deliberately isn't

`things` is a scratchpad, not an archive.

It holds work in motion. It's not a memory system, not a knowledge base, not where a decision lives forever. The durable record is the shipped code, the docs, and `git` — and value drains out of `things` into those continuously. A decision is enforced while its work is in flight, then it's embodied in the artifact or promoted to AGENTS.md. A note is consumed by the next triage pass. A closed ticket is purgeable.

The line that keeps it honest: **nothing in `things` is the only home of anything the project would die without.** Lose the database and you lose the in-flight window — coordination state, a few unshipped decisions, one cycle of learnings. You don't lose the project. If something precious has sat in `things` for months, that's a promotion that didn't happen — fix the promotion, don't turn the task store into a vault.
