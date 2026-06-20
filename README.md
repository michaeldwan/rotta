# things

A task system your coding agents can actually be trusted to drive.

You hand work to agents. They lose the thread between sessions, close things that
were never verified, rediscover the same bug twice, and hand you a "ready" queue
that's half-blocked. The problem isn't the agents — it's that the place they
track work is a markdown file or a ticket system built for humans, with no notion
of what's actually pickable, what blocks what, or what "done" means.

`things` is a local-first, queryable task store built for the agent first and the
human second. Work has an outcome, success conditions, and edges to other work.
"What can I pick up right now?" is a real query that accounts for blockers and
unfinished sub-work. "Done" is a gate, not a checkbox. And the whole thing runs
on one SQLite database on your machine — no service, no account, no cloud.

## You drive it with three sentences

The entire human surface is three spoken prompts. You say them; the agent does
the rest with the CLI.

### "let's plan it"

You describe what you want. The agent shapes it into a plan — a parent with
executable leaves, each carrying an outcome and walkable success conditions — and
files the whole tree in one transaction. Then a *separate* agent reviews the plan
before you commit to it, so the spec is sound before any code gets written.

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
$ things ready --scope 01ktya2nqm0
{"id":"01ktya2nrb","title":"Schema + migration","effective_status":"ready","unblocks":1}

$ things update 01ktya2nrb --body '{"status":"active"}'      # claim it
# ...does the work, then a separate session walks the conditions...
$ things update 01ktya2nrb --body '{"status":"done","message":"migration applied; \
  conditions 1-3 walked against the schema, all pass"}'
```

`ready` only ever shows work that's genuinely pickable — it hides anything with an
unfinished blocker or an open child. The queue tells the truth.

To run an entire plan end-to-end without babysitting it, the local `/things-execute` skill
drives the loop autonomously inside an isolated [`wt`](https://worktrunk.dev)
worktree — implementing each ready leaf, reviewing it, verifying it with fresh eyes,
committing, then stopping at a `wt merge` hand-off:

```console
$ wt switch --create -y -x claude branch-name -- --permission-mode auto --effort medium '/things-execute <id>'
```

### "let's triage"

When you've got a minute, you process the pile: new observations become planned
work or get dropped, escalations get routed, finished work gets confirmed,
context comments get drained into their durable home. Then it's back to planning.

```console
$ things ready
{"id":"01ks1279vh","title":"ready can't sort by seq under a plan","effective_status":"ready","unblocks":0}
{"id":"01ktw805my","title":"canceling a parent strands live children silently","effective_status":"ready","unblocks":0}
```

That's the whole cycle. Plan, do, triage — and the agent stays inside it without
you holding its hand.

## The cycle

```mermaid
flowchart LR
  subgraph cycle [The cycle]
    direction LR
    P["plan<br/>let's plan it"] --> D["do &lt;plan-id&gt;<br/>execute + verify"]
    D --> T["triage<br/>let's triage"]
    T --> P
  end
  subgraph inherit [How context travels]
    direction TB
    PL["plan"] -->|child_of| L1["leaf"]
    PL -->|child_of| L2["leaf"]
    C(["comment"]) -.->|attaches| PL
    C -.->|inherits down| L1
    C -.->|inherits down| L2
  end
```

A comment — a note or a stated decision — attaches to any work and inherits down
to every descendant. Pin "use a single table for this" to the plan, and whoever
picks up a leaf three levels down reads it in the same call that hands them the
work. Context reaches the doer without anyone re-explaining it.

## What it kills

- **Untrustworthy "ready" queues.** `things ready` derives pickability from
  blockers and open sub-work. If it shows up, you can start it.
- **Context lost between sessions.** A plan's body, decisions, and comments
  inherit to its leaves and arrive with `things show <id>`. A new session rebinds
  from a branch and an id — no handoff essay.
- **Work closed without verification.** `done` is a fresh-eyes gate: the
  conditions get walked against the actual artifact by a separate session, and
  that walk *is* the close message. The agent that did the work can't rubber-stamp
  it.
- **Discoveries filed into the void.** Hit a bug mid-task? It's one call to
  capture it as work, linked to what you were doing — not a stray line in a chat
  log nobody reads again.

## Installing (early testing)

This is the current setup for people trying `things` while it's still in flux.

Prerequisites: [mise](https://mise.jdx.dev) installed and activated.

```console
# Clone, install tool dependencies, build and install `things`, and wire it
# into your agent harnesses.
$ git clone https://github.com/michaeldwan/agent-tasks && cd agent-tasks
$ mise install           # installs Go, Node.js, Bun
$ mise run dogfood       # builds `things` into ~/bin, installs plugin integrations
```

`mise run dogfood` builds `things` into `~/bin`, then runs `things setup all`
to install the Claude Code, OpenCode, and pi integrations globally. Package
dependencies install invisibly through `mise deps` when tasks run. (pi only
installs if the `pi` CLI is on PATH; the others are unconditional.)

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
never from a type. An agent learns the full model — and the per-activity procedure
— by running `things prime` and `things prime <topic>` (the topics:
`planning`, `working`, `verifying`, `triage`, `start-project`).

## Going deeper

| Doc | What it is | Who reads it |
|---|---|---|
| **README.md** | This — the canonical overview | Start here |
| **VISION.md** | Why `things` exists — the problem and the thesis | Anyone sizing it up |
| **WORKFLOW.md** | How you work with it — the cycle and the model | Anyone adopting or driving it |
| **ARCHITECTURE.md** | How the tool is built — storage, sync, internals | Contributors and the curious |
| **JOURNAL.md** | The bootstrap log of building `things` with `things` | Anyone who wants the design story, warts and all |
