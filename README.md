# things

A task system your coding agents can actually be trusted to drive.

You hand work to agents. They lose the thread between sessions, close things that
were never verified, rediscover the same bug twice, and hand you a "ready" queue
that's half-blocked. The problem isn't the agents — it's that the place they
track work is a markdown file or a ticket system built for humans, with no notion
of what's actually pickable, what blocks what, or what "done" means.

`things` is a local-first, queryable task store built for the agent first and the
human second. The discipline, in one line: **identify the value, define the
outcome, diff the world to make it happen.** Planning fixes a target — one or
more GOALS, each an outcome (the end state, the value) fused to the verification
that tests it — and a first path to reach it. From there **the target holds
still and the path is free to reroute** as the work teaches you. You **verify
the outcome, not the implementation**, so the plan is free to change everything
about *how* without ever touching *what for*. "What can I pick up right now?" is
a real query that accounts for blockers and unfinished sub-work. "Done" is a
gate, not a checkbox. And the whole thing runs on one SQLite database on your
machine — no service, no account, no cloud.

## You drive it with three sentences

The entire human surface is three spoken prompts. You say them; the agent does
the rest with the CLI.

### "let's plan it"

You describe what you want. The agent shapes it into a plan — a parent with
executable leaves, each carrying one or more GOALS (an outcome fused to a
walkable verification) — and files the whole tree in one transaction. Then a
*separate* agent reviews the plan before you commit: could a cold agent ship
every leaf from the repo and the graph alone, with none of this planning
conversation? If anything load-bearing is still stuck in the chat, the plan
fails review and gets fixed — so the spec is sound, and self-contained, before
any code gets written. Once it holds, that reviewer stamps every goal
`approved`.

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
context, do the work, hand the result to fresh eyes who walk each goal and stamp
it, repeat. It engages you only when it has to — a blocker outside the plan, an
ambiguous spec, or a goal only a human can sign off (taste, approval).

```console
$ things ready 01ktya2nqm0
{"id":"01ktya2nrb","title":"Schema + migration","frontier":"ready","unblocks":1}

$ things update 01ktya2nrb --body '{"status":"active"}'      # claim it
# ...does the work, then a separate session walks the goals...
$ things update 01ktya2nrb --body '{"goals":[{"id":"01ktya2ns1","stamp":{"verdict":"achieved","note":"migration applied; \
  ran against the schema, matches"}}]}'
$ things update 01ktya2nrb --body '{"status":"planned"}'     # release the claim — now reviewable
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
{"id":"01ks1279vh","title":"tree --depth panics on a cyclic relates_to edge","frontier":"ready","unblocks":0}
{"id":"01ktw805my","title":"canceling a parent strands live children silently","frontier":"ready","unblocks":0}
```

That's the whole cycle. Plan, do, triage — and the agent stays inside it without
you holding its hand.

## The loop runs on a fixed anchor

The route can change every pass; the goals can't. `plan` declares every goal and
must clear review (each goal stamped `approved`) before any leaf runs; the loop
picks ready work, does it, and verifies **the outcome, not the implementation**
— not the steps the route happened to take. A failed check or a fresh discovery
loops straight back into `ready`, which re-derives what's pickable from the
graph as it now stands.

```mermaid
flowchart LR
  PLAN["plan"]
  subgraph route ["the route — re-derived every pass"]
    direction LR
    RDY["ready"] --> EX["execute"] --> V{"verify<br/>vs goals"}
    V -->|"fail / new work"| RDY
  end
  PLAN -->|"review: could a cold agent ship every leaf?"| RDY
  V -->|"goals achieved"| REV(["reviewable"])
  OUT{{"goals — fixed"}}
  PLAN -. sets & approves .-> OUT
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

## Model tiers

`/things:execute` spawns several subagents per leaf, and they don't all deserve the
same model. Prime doesn't prescribe one — it tells the orchestrator *where the demand
sits* and hands it the choice, spawn by spawn. It reasons in three functional tiers,
never a concrete model name, so the guidance doesn't rot as models ship:

- **cheap** — the fastest small model available
- **standard** — the default workhorse
- **deep** — the most capable model available

| Step | Leans | Why |
|---|---|---|
| Planning's blind plan review | deep | Comprehension is the work — catching what the planner missed pays for the capable model. |
| Execution orchestrator (the loop itself) | *(unpinned — runs on your session's model)* | It's judgment and dispatch, not comprehension load, so any driver model works. |
| A leaf's worker (IMPLEMENT) | standard | The plan already did the comprehension; execution shouldn't need the frontier tier by default. |
| Fresh-eyes verifier (ACCEPT) | standard | Walking goals against an artifact is a check, not open-ended reasoning. |
| Code-review invocation | standard | The one call is coordination — the project's configured review skill makes its own internal model choices. |

These are leanings, not a policy the agent has to satisfy. The orchestrator decides
each spawn's model before spawning, from the models its harness is configured for —
elevating a genuinely hard leaf to deep by its own judgment, and dropping a mechanical
step cheaper when it can. When it can't confidently name a configured model for a tier,
the spawn inherits the session's model — a fallback, not a free default, since an
expensive session that inherits everywhere runs the whole fan-out at that price. Each
harness exposes the choice differently (a per-spawn `model` param, a
config file, or — with no per-spawn lever — running that step in the orchestrator's
own session); see `things prime executing` for your harness's mechanism.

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
  accretes without anyone rewriting (and risking corrupting) a goal it's
  working toward.
- **Work closed without verification.** `reviewable` is a fresh-eyes gate: each
  goal's verification gets walked against the actual artifact by a separate
  session, and that walk *is* the stamp's note. It grades the outcome, not the
  steps the route took. The agent that did the work can't rubber-stamp it — and
  closing to `done` is still a human call.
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

There's nothing to configure per project. The local store lives in `$THINGS_DIR`,
defaulting to `$XDG_CONFIG_HOME/things` (`~/.config/things` when unset), with
`things.db`, backups, sync config/state, and the sync lock inside it. `THINGS_DB`
and `--db` still work briefly as exact DB-path compatibility; when used, the DB
path is exact and its parent directory holds the sibling storage files. Don't
combine them with `THINGS_DIR`.

In any git repo, `things` uses the origin remote as the project boundary
automatically — `list`, `ready`, and `tree` scope to it without a flag. For a
non-repo directory (a notes folder, say), drop a `.things.toml` with
`project = "<name>"` at the root. Run `things prime` anytime to see what boundary
resolved.

Then point your agent at a fresh project and say "let's plan it."

## Updating

Because the skills are thin pointers to `things prime <topic>`, the procedure they
reference updates as soon as the binary changes. After pulling:

```console
$ git pull
$ mise run dogfood
```

## Sync (optional)

`things` is local-first — one SQLite DB on your machine, no service. Sync is
opt-in and stays serverless: it ships that DB through a **git remote** so several
machines (or several agents) converge on one backlog. Pull merges the remote's
snapshot into your full local DB; push sends yours back. The merge is row-level
last-writer-wins, so two machines editing different things both win.

Point it at an empty git repo and seed it:

```console
$ things sync setup git@github.com:you/my-things-sync.git
```

That writes `config.json` (the remote) and `sync-state.json` inside `$THINGS_DIR`
(this machine's identity, derived automatically — no fields to fill in), then
does the first push. On a second machine, run the same command against the same
URL — the initial pull brings the backlog down. If `sync-state.json` ever goes
missing next to an existing `config.json` — a hand-copied config, a wiped state
file — the next sync command rebuilds it instead of erroring, so there's nothing
to hand-write. From then on, one command runs a full pull → merge → push:

```console
$ things sync
```

### Multiple remotes and scope filters

A remote can carry a `filters` list so it receives only part of your backlog —
push everything to a personal remote, but only one project's things to a shared
team remote. Filtering is export-only: a filtered remote gets just the matching
things plus their properties, comments, and edges with both ends in the set;
pull always merges the full remote snapshot back.

Add each remote with `sync setup` — the same command that seeds the first one,
just with a `--name`. It's additive: a new name is appended to `config.json`,
and everything already configured is left alone. Give a filtered remote its
scope with `--filters` (repeat the flag for an OR list):

```console
$ things sync setup git@github.com:team/things.git \
    --name team --filters git:github.com/team/project
```

That leaves `$THINGS_DIR/config.json` holding both remotes:

```json
{
  "remotes": [
    {
      "name": "default",
      "remote": "git@github.com:you/my-things-sync.git",
      "branch": "main"
    },
    {
      "name": "team",
      "remote": "git@github.com:team/things.git",
      "branch": "main",
      "filters": [{ "scope": "git:github.com/team/project" }]
    }
  ]
}
```

To change an existing remote — new URL, branch, or filters — re-run `sync setup`
with the same `--name` and `--force`. That's a full replace of that one remote:
its URL, branch, and filters are overwritten (omitting `--filters` clears them),
and its sync history is reset so the next sync re-seeds it from scratch. Other
remotes are untouched. Without `--force`, reusing an existing name is an error,
so you can't clobber a remote by accident.

You can still hand-edit `config.json` for things the flags don't cover, like
reordering remotes — but you never have to, and adding a remote by hand is the
path that used to bite people. A `scope` filter matches a thing whose `scopes`
contain that value — so to use filters you need to know how a thing gets scoped.

#### Projects and scopes

Every thing is stamped at creation with the **scope** of the project it was
created in, and a project resolves two ways (a thing gets the union of whatever
resolves):

- **A git repo** — `things` normalizes the origin remote to `git:<host>/<path>`,
  e.g. `git:github.com/team/project`. Automatic; nothing to configure.
- **A named project** — drop a `.things.toml` with `project = "<name>"` at a
  directory root, and things created under it are scoped `project:<name>`. This
  is how a non-repo directory (a notes folder, say), or a repo you'd rather group
  by name, gets a stable boundary. (Setting `THINGS_PROJECT=<name>` pins the same
  scope for one-off automation.)

These scopes are the same boundary `list`, `ready`, and `tree` use to scope to
the current project automatically — `things prime` prints whichever scope
resolved. A sync filter just reuses them, so it can target either form, and
`filters` is an OR list — a thing exports to a remote if it matches any entry.

A scope filter is a shell-style glob whose only wildcards are `*` and `?`, both
segment-bounded, so they match within one `/`-delimited segment and never cross a
`/`. `git:github.com/team/*` matches `git:github.com/team/project` but not
`git:github.com/team/sub/project`; `?` matches exactly one non-`/` character.
Every other character is matched literally, so a filter with no `*`/`?` is a plain
exact match, unchanged from before:

```json
"filters": [
  { "scope": "git:github.com/team/project" },
  { "scope": "project:acme" }
]
```

`things sync` runs every remote in turn (a failure on one doesn't skip the rest);
`things sync run --remote <name>` runs one; `things sync status` prints one line
per remote.

See **docs/sync.md** for the merge rules, conflict handling, and the wire format.

## The model, in one breath

Two nouns. **Work** is the thing to be done — it carries a status (`observed →
planned → active → submitted → done`), one or more goals, and edges to other
work. A **goal** fuses an outcome to its verification and moves `declared →
approved → achieved` via append-only stamps — a verdict nested in that goal's
entry on `update`/`apply`: `{"goals":[{"id":"<goal-id>","stamp":{"verdict":"..."}}]}`.
**Comments** are notes: context or a stated decision,
captured in one call, inheriting down to descendants. That's it. Issues, plans,
tasks, and questions are all just work wearing a `subtype` label; behavior comes
from status and edges, never from a type. Planning fixes a target — one or more
goals, each an outcome and the verification that tests it — and a first path;
execution is free to reroute the path while the target holds still; verification
grades the outcome, not the implementation. An agent learns the full model — and the per-activity procedure
— by running `things prime` and `things prime <topic>` (the topics:
`planning`, `working`, `executing`, `verifying`, `triage`, `operating`, `start-project`).

## Going deeper

| Doc | What it is | Who reads it |
|---|---|---|
| **README.md** | This — the canonical overview | Start here |
| **docs/VISION.md** | Why `things` exists — the problem and the thesis | Anyone sizing it up |
| **docs/WORKFLOW.md** | How you work with it — the cycle and the model | Anyone adopting or driving it |
| **docs/ARCHITECTURE.md** | How the tool is built — storage, sync, internals | Contributors and the curious |
| **docs/sync.md** | How sync works — setup, multi-remote scope filters, merge rules, wire format | Anyone syncing across machines |
| **docs/JOURNAL.md** | The bootstrap log of building `things` with `things` | Anyone who wants the design story, warts and all |
