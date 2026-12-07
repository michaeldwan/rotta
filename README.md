# rotta

> **rotta** /ˈrot.ta/ ("ROHT-tah") · *noun, Italian* — a plotted course or route toward a destination.

A planning and execution workflow for coding agents, optimized for human attention spans.

It's a set of skills backed by an MCP server and dashboard deployed to your Cloudflare account.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/hero-graph-dark.gif">
  <source media="(prefers-color-scheme: light)" srcset="docs/images/hero-graph-light.gif">
  <img width="760" alt="Animated rotta dependency graph showing parallel agents executing subplans, capturing mid-run notes, adapting a bug note into a task wired into the graph, verifying goals, and landing in Needs review." src="docs/images/hero-graph-light.gif">
</picture>

Here's the TLDR process:

1. **Plan (`/rotta:plan`):** Talk through what you want until you agree on explicit goals and how to verify them. A fresh session reviews the plan for gaps before any code is written.
2. **Execute (`/rotta:execute`):** Parallel subagents build the task graph in isolated worktrees until the goals are verified. The plan adapts to changes in execution as long as the goals remain the same.
3. **Review:** Come back to finished work. Test it out, provide feedback, ask questions, and ship when ready.

<details>
<summary><strong>Ask your agent if this fits how you work</strong></summary>

```text
Look at https://github.com/michaeldwan/rotta (read README.md, docs/how-it-works.md, and the procedures in prime/). Then check my recent sessions and tell me where this workflow fits how I actually work, and which part I should try first. rotta is free, sets up in a few minutes on my own Cloudflare account, and comes out again with `rotta uninstall` and deleting the Worker.
```

</details>

## Why I built this

Coding agents are quite good at reaching a goal over hours or days if they have clear
instructions. Without that they require a meatspace babysitter to keep them on track.
Or worse, they burn tokens rushing to build what you asked for before understanding 
what you actually _actually_ need.

I wanted a workflow that would push me to articulate my goals, and then author a plan 
that could achieve them without me steering or devolving into slop.

In practice I kept hitting the same problems:

- **Expectations and objectives aren't defined.**
  Without a clearly defined goal, and a way to verify it, agents will vibe their 
  way to an objective that I asked for, but not always what I wanted. When agents 
  are instructed to push me for explicit goals, I'm forced to think about what
  I actually want and why I want it. 
- **The plan has ambiguities.**
  I usually start with a vague idea and sharpen it into a plan. That session has
  all the important context and decisions, but the plan it writes is a summary whose 
  ambiguities and defects only surface while building. I needed a way to review the 
  plan with a fresh session before anything is built.
- **Markdown specs rot.** 
  I'll riff on an idea until I have a solid multi-step plan in markdown files.
  The sycophants applaud my genius! But things fall apart the further into the 
  plan I build. Plans written before execution are a best guess that doesn't reflect
  decisions and realizations discovered doing the work. Each step seems clear, but
  it _feels_ like going in circles instead of making progress.
- **Agents get distracted with tangents.**
  Agents run into things nobody planned for during implementation, and I don't want
  tangents to destroy momentum. I needed a guilt-free way for agents to drop a
  note for the coordinator to triage and keep moving.
- **I was a meatspace coordinator for long runs.** 
  Manually coordinating agents is a waste of attention. I wanted a loop that can 
  execute a dependency graph of parallel tasks, verifying goals along the way, all 
  while I sleep.

This is the workflow that I've been using since mid 2026. It's not perfect, but it
works pretty damn well for me. Maybe it'll work for you too. Use it. Copy it. I don't 
care. Just go build cool stuff.

## How it works

Every agent you run, on any machine, connects to the same server. It holds
your plans, their tasks, and notes about things noticed along the way. Each
plan has goals, an outcome paired with a way to verify it: work can't start
until you approve them, and the plan can't close until each one is achieved.
The server works out which tasks are ready, agents claim what they're
building, and a live dashboard puts whatever is waiting on you at the top.
[How it works](docs/how-it-works.md) covers the model in full.

### Plan

Give this phase your attention. Start with a vague idea, a bug report, or a
note you saved earlier, and talk it through with your agent. When it has shape,
run `/rotta:plan`. The agent proposes the whole plan in one message: what gets
built, what's left out, the tasks, and the goals with how to verify each one.

Go back and forth until the goals say what you expect, then approve. The plan
is filed on the server and a fresh agent that never saw your conversation
reviews it for gaps and verifications that can't actually run, while they're
still cheap to fix.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/plan-session-dark.png">
  <source media="(prefers-color-scheme: light)" srcset="docs/images/plan-session-light.png">
  <img width="720" alt="A /rotta:plan session in Claude Code proposing a landing page email signup plan, adding IP rate limiting from feedback, filing T14, approving both goals, and running a fresh-session review." src="docs/images/plan-session-light.png">
</picture>

*A `/rotta:plan` session: one complete proposal, one round of feedback, filed as `T14` with approved goals and reviewed in a fresh session.*

### Execute

Run `/rotta:execute T14` and walk away. Your existing agent session coordinates
the build using its native subagent tool and git worktrees — there's no separate
daemon or agent wrapper:

- Independent tasks run in parallel, each in a fresh subagent with its own git
  worktree, merging back into the run's branch as they finish.
- The coordinator adds, cancels, and reorders tasks as the work takes shape,
  and fixes defects agents notice inside the plan's scope.
- It never changes your goals. If a goal turns out to be wrong, it stops and
  waits for you.
- Once all tasks land, it runs the project's checks and every goal's
  verification. If anything fails, it fixes the work and runs it again.

The run commits to its branch and stops there. Landing or shipping it is up to
you.

### Review

When the run finishes, the plan moves to **Needs you** in the dashboard with
recorded evidence for every goal:

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/dashboard-review-dark.png">
  <source media="(prefers-color-scheme: light)" srcset="docs/images/dashboard-review-light.png">
  <img width="760" alt="The rotta dashboard on Needs you with a finished plan ready for review, showing verified goals with recorded results, completed tasks, and notes left for review." src="docs/images/dashboard-review-light.png">
</picture>

*A finished plan in the dashboard before closing: verified goals with recorded results, completed tasks, and open notes left for review.*

There's no command for this phase. Try what was built, then ask your agent to
walk through the plan with you. For each note the run left behind, like `T19`
and `T20` above, you fix it now, add it to the plan, move it to the inbox for
later, or drop it. When you're happy, merge or ship the work and close the
plan.

## Get started

rotta runs on your own Cloudflare account, for free. Install the CLI, deploy
the server, connect your agents, then run a first plan. None of it needs a
clone of this repo.

You need:

- macOS or Linux, with Claude Code, Codex, pi, Antigravity or another MCP
  client.
- A Cloudflare account. The free plan is enough.
- [Node](https://nodejs.org) 24, [pnpm](https://pnpm.io) and git, to deploy.

### 1. Install the CLI

The `rotta` CLI is a single binary for macOS and Linux. Install it on each
machine one of these ways:

```sh
# The install script
curl -fsSL https://raw.githubusercontent.com/michaeldwan/rotta/main/install.sh | sh

# npm
npm install -g rotta

# mise
mise use -g github:michaeldwan/rotta
```

See [Install the CLI](docs/connect-agents.md#install-the-cli) for more.

### 2. Deploy the server

Open your agent in a new empty directory, such as `~/rotta-deployment`, and
paste:

```text
Set up rotta on my Cloudflare account and help me connect my agent, following https://github.com/michaeldwan/rotta/blob/main/skills/rotta-cloudflare-setup/SKILL.md. Ask me for my Worker name, hostname, and allowed email addresses first, and get my approval before making any change to my Cloudflare account or local agent config.
```

To do it by hand instead, follow the [Cloudflare guide](docs/cloudflare.md).

<details>
<summary><strong>What you get and what it costs</strong></summary>

A deployment is one Cloudflare Worker at a hostname you choose, behind
Cloudflare Access so only the email addresses you list can sign in. Everyone
on that list can read and write every project on the deployment. It's built
from a small repo of your own that depends on `@michaeldwan/rotta-worker`.

The hostname is a subdomain on a domain you already have on Cloudflare, or a
free `workers.dev` address. It costs nothing: rotta fits within Cloudflare's
free plans, and enabling Zero Trust and R2 walks you through a $0 checkout.

</details>

### 3. Connect your agents

On each machine, run setup with your server's hostname:

```sh
rotta setup --url https://rotta.example.com
```

Setup signs you in through Cloudflare Access in your browser and connects each
of Claude Code, Codex, pi and Antigravity it finds on your `PATH`. It prints
what it did for each agent and what to do next. If your agent already ran
setup while deploying, this machine is done.

Each repo works in a project named after its `origin` remote. To pick another
name, run `rotta config set project <name>` in the repo
([Choose a project](docs/connect-agents.md#choose-a-project)).

<details>
<summary><strong>Claude Code</strong></summary>

- **Commands:** `/rotta:plan`, `/rotta:execute`, `/rotta:triage`
- **After setup:** restart Claude Code. `claude mcp list` shows
  `plugin:rotta:rotta`.

</details>

<details>
<summary><strong>Codex</strong></summary>

- **Commands:** `$rotta:plan`, `$rotta:execute`, `$rotta:triage`
- **After setup:** start a new thread. `codex mcp list` shows `rotta`.

</details>

<details>
<summary><strong>pi</strong></summary>

- **Commands:** `/rotta-plan`, `/rotta-execute`, `/rotta-triage`
- **After setup:** start a new session or run `/reload`. `pi list` shows
  `npm:@michaeldwan/pi-rotta`.
- **Parallel runs:** pi has no subagent tool of its own, so install a
  subagent extension before running `/rotta-execute` on more than one task
  ([Parallel execute runs](docs/connect-agents.md#parallel-execute-runs)).

</details>

<details>
<summary><strong>Antigravity</strong></summary>

- **Commands:** `/rotta-plan`, `/rotta-execute`, `/rotta-triage`
- **After setup:** start a new session. `agy mcp list` shows `rotta`.

</details>

<details>
<summary><strong>Other MCP clients</strong></summary>

Run `rotta setup --url https://rotta.example.com generic --skills-dir <dir>`.
It prints a stdio server entry
to add to your client and copies the `rotta-plan`, `rotta-execute` and
`rotta-triage` skills into `<dir>`. Without a skills directory, use the
server's `planning`, `execute` and `triage` MCP prompts. See
[Other agents](docs/connect-agents.md#other-agents) for setting the project.

</details>

[Connect agents](docs/connect-agents.md) covers hooks, the config file, and
troubleshooting.

### 4. First run

1. Open the dashboard at your server's hostname, such as
   `https://rotta.example.com/`.
2. Start a new agent session in a repo and ask it to create the project.
   Projects aren't created automatically.
3. Talk through something you want built, then run `/rotta:plan`. The
   commands here are Claude Code's; each agent's section above has its own.
4. Run `/rotta:execute T<n>` with the id planning gave you.
5. Review the finished plan in the dashboard under **Needs you**.
6. When notes pile up in the inbox, run `/rotta:triage`.

If something doesn't connect, `rotta status` shows what a directory is
connected to, and `rotta doctor` finds problems and says how to fix each.

## Upgrade

A release updates the server and the tools on each machine. Upgrade the server
first: [Update a deployment](docs/cloudflare.md#update-a-deployment). Then on
each machine, upgrade the CLI the way you installed it and run `rotta setup`
again: [Update](docs/connect-agents.md#update).

## Uninstall

```sh
rotta uninstall
```

This takes rotta out of every agent on the machine and removes its config
file, sign-ins and binary, without asking first. A CLI that npm or mise
installed stays, and it prints the command that removes it.
`rotta uninstall codex` removes rotta from one agent only. Your projects stay
on the server ([Uninstall](docs/connect-agents.md#uninstall)).

To remove the server too, do that first, while the CLI can still pull your
projects. Open your agent in the deployment repo and paste:

```text
Delete my rotta deployment, following the "Delete a deployment" section of https://github.com/michaeldwan/rotta/blob/main/skills/rotta-cloudflare-setup/SKILL.md. Offer to `rotta pull` each project first so I keep a copy, and get my approval before each change to my Cloudflare account.
```

Or follow [Delete a deployment](docs/cloudflare.md#delete-a-deployment) by
hand.

## FAQ

<details>
<summary><strong>Can I mix Claude Code, Codex, and pi — or use this with a team?</strong></summary>

Yes. Every agent talks to the same MCP server, so they can claim sibling tasks
under the same plan across one machine or several. Everyone on your Cloudflare
Access allowlist shares the deployment, with writes attributed by user,
machine, agent, and model.

</details>

<details>
<summary><strong>How does this work alongside GitHub Issues, Linear, or Jira?</strong></summary>

They hold the request; rotta holds the working state of building it. An issue
says what someone wants and stays where your team discusses and prioritizes
it. rotta holds what your agents need while they build: the plan, its goals,
the task graph, claims, and notes. Start a plan from an issue, and link the
finished work back to it.

</details>

<details>
<summary><strong>Why a Cloudflare Worker instead of local markdown or SQLite?</strong></summary>

Local files break down once multiple worktrees, sessions, harnesses, or
machines touch the same plan. A Worker gives every agent one source of truth, a
live dashboard from anywhere, server-enforced goal locks and claim leases, and
nightly R2 backups — all on Cloudflare's free tier behind Access.

</details>

<details>
<summary><strong>What happens if an agent compacts or crashes mid-run?</strong></summary>

The graph, ancestor context, and comments live on the server. After compaction,
the coordinator calls `ready` and picks up where it left off. Claims use a
30-minute lease, so a dead worker releases its task automatically.

</details>

<details>
<summary><strong>Can agents edit my goals or mark work done without verifying?</strong></summary>

No. Approvals are bound by digest to the exact goal and verification text, so
any edit drops approval and blocks work. Plans can't close `done` until every
goal is marked `achieved` with recorded evidence.

</details>

<details>
<summary><strong>Is this an agent swarm / orchestrator?</strong></summary>

It's the state and workflow layer underneath one. rotta doesn't wrap your
models or run a daemon; it gives the agents you already use a shared task
graph, claim leases, and verifiable goals so parallel subagents can coordinate
without stepping on each other.

</details>

## Docs

| Task                                      | Guide                                    |
| ----------------------------------------- | ---------------------------------------- |
| Understand plans, tasks, notes, and goals | [How it works](docs/how-it-works.md)     |
| Deploy, configure, update, and back up    | [Cloudflare](docs/cloudflare.md)         |
| Connect Claude Code, Codex, pi, or others | [Connect agents](docs/connect-agents.md) |
| Find your way around the codebase         | [Architecture](docs/architecture.md)     |
| Report a vulnerability                    | [Security](SECURITY.md)                  |

## Contributing

To work on rotta, or to look around a local copy with generated sample data,
see [CONTRIBUTING.md](CONTRIBUTING.md). That copy is for development; to use
rotta, deploy it.

## License

[MIT](LICENSE)
