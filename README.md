# things

A task system your coding agents can actually be trusted to drive.

You hand work to agents. They lose the thread between sessions, close things that
were never verified, rediscover the same bug twice, and hand you a "ready" queue
that's half-blocked. The problem isn't the agents — it's that the place they
track work is a markdown file or a ticket system built for humans, with no notion
of what's actually pickable, what blocks what, or what "done" means.

`things` is a local-first, queryable task store built for the agent first and the
human second. The discipline, in one line: **identify the value, define the
outcome, diff the world to make it happen.** Planning fixes a target —
the outcome (the end state, the value) and the conditions that test it — and a
first path to reach it. From there **the target holds still and the path is
free to reroute** as the work teaches you. You **verify the outcome, not the
implementation**, so the plan is free to change everything about *how* without
ever touching *what for*. "What can I pick up right now?" is a real query that
accounts for blockers and unfinished sub-work. "Done" is a gate, not a checkbox.
And the whole thing runs on one SQLite database on your machine — no service, no
account, no cloud.

## You drive it with three sentences

The entire human surface is three spoken prompts. You say them; the agent does
the rest with the CLI.

### "let's plan it"

You describe what you want. The agent shapes it into a plan — a parent with
executable leaves, each carrying an outcome and walkable success conditions — and
files the whole tree in one transaction. Then a *separate* agent reviews the plan
before you commit: could a cold agent ship every leaf from the repo and the graph
alone, with none of this planning conversation? If anything load-bearing is still
stuck in the chat, the plan fails review and gets fixed — so the spec is sound,
and self-contained, before any code gets written.

```console
$ things tree 01ktya2nqm0
{"id":"01ktya2nqm0","title":"Add email signup","subtype":"plan","status":"planned",
 "children":[
   {"id":"01ktya2nrb","title":"Schema + migration","status":"planned"},
   {"id":"01ktyh59zf","title":"Signup endpoint","status":"planned"},
   {"id":"01ktymk11c","title":"Confirmation email","status":"planned"}]}
```

You get a reviewed, executable plan — not a wall of prose you have to babysit.

### "do <plan-id>"

The agent runs the loop on its own: pick the next actionable leaf, read its full
context, do the work, hand the result to fresh eyes for verification, close it,
repeat. It engages you only when it has to — a blocker outside the plan, an
ambiguous spec, or a condition only a human can sign off (taste, approval).

```console
$ things ready 01ktya2nqm0
{"id":"01ktya2nrb","title":"Schema + migration","effective_status":"ready","unblocks":1}

$ things update 01ktya2nrb --body '{"status":"active"}'      # claim it
# ...does the work, then a separate session walks the conditions...
$ things update 01ktya2nrb --body '{"status":"done","message":"migration applied; \
  conditions 1-3 walked against the schema, all pass"}'
```

`ready` only ever shows work that's genuinely pickable — it hides anything with an
unfinished blocker or an open child. The queue tells the truth.

To run an entire plan end-to-end without babysitting it, the local `/things:execute` skill
drives the loop autonomously inside an isolated `git worktree` — implementing
each ready leaf, reviewing it, verifying it with fresh eyes, committing, then stopping at a
manual merge hand-off. To start, create the worktree from your default-branch checkout
(where `<branch>` is a short name for this run):

```console
$ git worktree add -b <branch> ../<branch>
$ cd ../<branch>
```

Start the agent in that directory and run `/things:execute <id>`.

### "let's triage"

When you've got a minute, you process the pile: new observations become planned
work or get dropped, escalations get routed, finished work gets confirmed,
context comments get drained into their durable home. Then it's back to planning.

```console
$ things ready
{"id":"01ks1279vh","title":"tree --depth panics on a cyclic relates_to edge","effective_status":"ready","unblocks":0}
{"id":"01ktw805my","title":"canceling a parent strands live children silently","effective_status":"ready","unblocks":0}
```

That's the whole cycle. Plan, do, triage — and the agent stays inside it without
you holding its hand.

## The loop runs on a fixed anchor

The route can change every pass; the outcome can't. `plan` sets the outcome and
must clear review before any leaf runs; the loop picks ready work, does it, and
verifies **the outcome, not the implementation** — not the steps the route
happened to take. A failed check or a fresh discovery loops straight back into
`ready`, which re-derives what's pickable from the graph as it now stands.

```mermaid
flowchart LR
  PLAN["plan"]
  subgraph route ["the route — re-derived every pass"]
    direction LR
    RDY["ready"] --> EX["execute"] --> V{"verify<br/>vs outcome"}
    V -->|"fail / new work"| RDY
  end
  PLAN -->|"review: could a cold agent ship every leaf?"| RDY
  V -->|"outcome met"| DONE(["done"])
  OUT{{"outcome — fixed"}}
  PLAN -. sets .-> OUT
  V -. grades against .-> OUT
```

And context rides the graph down to wherever the work lands:

```mermaid
flowchart TB
  PL["plan"] -->|child_of| L1["leaf"]
  PL -->|child_of| L2["leaf"]
  C>"comment — decision pinned up front,<br/>or a note appended mid-flight"] -. attaches .-> PL
  C -. inherits down .-> L1
  C -. inherits down .-> L2
```

A comment — a note or a stated decision — attaches to any work and inherits down
to every descendant. Pin "use a single table for this" to the plan, and whoever
picks up a leaf three levels down reads it in the same call that hands them the
work. Context reaches the doer without anyone re-explaining it.

## What it kills

- **Untrustworthy "ready" queues.** `things ready` derives pickability from
  blockers and open sub-work. If it shows up, you can start it.
- **Plans only their author can run.** A plan passes review only if a cold agent
  could execute every leaf from the repo and the graph alone. That's the proof the
  frontloaded thinking landed in the store, not in the conversation you're about
  to throw away.
- **Context lost between sessions.** A plan's body, decisions, and comments
  inherit to its leaves and arrive with `things show <id>`. A new session rebinds
  from a branch and an id — no handoff essay. And mid-flight, an agent narrates
  what it learns by *appending* a comment, never by editing the spec — so context
  accretes without anyone rewriting (and risking corrupting) the outcome it's
  working toward.
- **Work closed without verification.** `done` is a fresh-eyes gate: the
  conditions get walked against the actual artifact by a separate session, and
  that walk *is* the close message. It grades the outcome, not the steps the route
  took. The agent that did the work can't rubber-stamp it.
- **Discoveries filed into the void.** Hit a bug mid-task? It's one call to
  capture it as work, linked to what you were doing — not a stray line in a chat
  log nobody reads again.

## Installing (early testing)

This is the current setup for people trying `things` while it's still in flux.

Prerequisites: [mise](https://mise.jdx.dev) installed and activated.

```console
# Clone, install tool dependencies, build and install `things`, and wire it
# into your agent harnesses.
$ git clone https://github.com/michaeldwan/things && cd things
$ mise install           # installs Go, Node.js, Bun
$ mise run dogfood       # builds `things` into ~/bin, installs plugin integrations
```

`mise run dogfood` builds `things` into `~/bin`, then runs `things setup all`
to install the Claude Code, OpenCode, pi, and Codex integrations globally.
Package dependencies install invisibly through `mise deps` when tasks run.
Integrations whose CLI is missing are skipped so one absent harness doesn't block
the others.

If you only want the binary without agent integrations, run `mise run binstall`.

There's nothing to configure per project. In any git repo, `things` uses the
origin remote as the project boundary automatically — `list`, `ready`, and `tree`
scope to it without a flag. For a non-repo directory (a notes folder, say), drop a
`.things.toml` with `project = "<name>"` at the root. Run `things prime` anytime
to see what boundary resolved.

Then point your agent at a fresh project and say "let's plan it."

## Updating

Because the skills are thin pointers to `things prime <topic>`, the procedure they
reference updates as soon as the binary changes. After pulling:

```console
$ git pull
$ mise run dogfood
```

## The model, in one breath

Two nouns. **Work** is the thing to be done — it carries a status (`observed →
planned → active → submitted → done`), an outcome, conditions, and edges to other
work. **Comments** are notes: context or a stated decision, captured in one call,
inheriting down to descendants. That's it. Issues, plans, tasks, and questions
are all just work wearing a `subtype` label; behavior comes from status and edges,
never from a type. Planning fixes a target — the outcome and the conditions that
test it — and a first path; execution is free to reroute the path while the
target holds still; verification grades the outcome, not the implementation. An agent learns the full model — and the per-activity procedure
— by running `things prime` and `things prime <topic>` (the topics:
`planning`, `working`, `executing`, `verifying`, `triage`, `start-project`).

## Going deeper

| Doc | What it is | Who reads it |
|---|---|---|
| **README.md** | This — the canonical overview | Start here |
| **docs/VISION.md** | Why `things` exists — the problem and the thesis | Anyone sizing it up |
| **docs/WORKFLOW.md** | How you work with it — the cycle and the model | Anyone adopting or driving it |
| **docs/ARCHITECTURE.md** | How the tool is built — storage, sync, internals | Contributors and the curious |
| **docs/JOURNAL.md** | The bootstrap log of building `things` with `things` | Anyone who wants the design story, warts and all |
