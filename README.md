# rotta

A planning and execution workflow for coding agents, optimized for human attention spans.

It's a set of skills backed by an MCP server and dashboard deployed to your Cloudflare account.

Here's the TLDR process:

1. **Plan (`/rotta:plan`):** Talk through what you want until you agree on explicit goals and how to verify them. A fresh session reviews the plan for gaps before any code is written.
2. **Execute (`/rotta:execute`):** Parallel subagents build the task graph in isolated worktrees until the goals are verified. The plan adapts to changes in execution as long as the goals remain the same.
3. **Review:** Come back to finished work. Test it out, provide feedback, ask questions, and ship when ready.

<details>
<summary><strong>Ask your agent if this fits how you work</strong></summary>

```text
Look at https://github.com/michaeldwan/rotta (read README.md, docs/how-it-works.md, and the procedures in prime/). Then check my recent sessions and tell me honestly whether this workflow is worth trying for how I actually work -- where would it have helped, where would it just add overhead, and what are the catches?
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

### The model

Every agent you run, on any machine, connects to the same server. It tracks:

- **Plans, tasks, and notes.** A plan is the work toward an outcome. Tasks are
  its pieces. Notes are bugs, ideas, or questions noticed along the way. Plans
  can nest inside plans, and every task inherits context from the plans above
  it so the agent knows what the work is for.
- **Goals.** Each plan has goals pairing an outcome with a verification. Work
  under a plan can't start until its goals are approved, and the plan can't
  close until every goal is achieved.
- **What's ready.** Tasks can block other tasks, and the server works out which
  ones are ready, blocked, or reviewable on every read. Unblocked tasks run in
  parallel. Notes never block a plan from closing.
- **Claims and comments.** Agents claim the task they're building on a
  30-minute lease and leave comments for each other, so multiple sessions can
  work one plan safely.

A live dashboard shows all of it and puts everything waiting on you at the top.

### The workflow

#### Plan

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

#### Execute

Run `/rotta:execute T14` and walk away. That session coordinates the build:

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

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/dashboard-graph-dark.png">
  <source media="(prefers-color-scheme: light)" srcset="docs/images/dashboard-graph-light.png">
  <img width="760" alt="The rotta graph view mid-execution showing parallel subplans, claimed and ready tasks, completed upstream work, a linked note, and downstream merge points." src="docs/images/dashboard-graph-light.png">
</picture>

*A plan mid-run in the graph view: completed foundation tasks fanning out across parallel subplans, with claimed and ready work converging on downstream merge points.*

#### Review

When the run finishes, the plan moves to **Needs you** in the dashboard with
recorded evidence for every goal:

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/dashboard-review-dark.png">
  <source media="(prefers-color-scheme: light)" srcset="docs/images/dashboard-review-light.png">
  <img width="760" alt="The rotta dashboard on Needs you with a finished plan ready for review, showing verified goals with recorded results, completed tasks, and notes left for review." src="docs/images/dashboard-review-light.png">
</picture>

*A finished plan in the dashboard before closing: verified goals with recorded results, completed tasks, and open notes left for review.*

There's no command for this phase. Try what was built, then ask your agent to
walk through the plan with you. For any out-of-scope notes the run left behind,
like `T19` and `T20` above, pick one:

- **Fix it now**, if it's small and doesn't change a goal.
- **Add it to this plan**, as a new task that runs before you ship.
- **Move it out** of the plan, into the inbox for later.
- **Drop it**, with a reason.

Some work needs no review at all: if the goal was "upgrade dependency to v5",
it's done or it isn't. When you're happy, merge or ship it and close the plan.

See [How it works](docs/how-it-works.md) for the full walkthrough, including
claims, triage, hooks, and model tiers.

## Get started

rotta runs on your own Cloudflare account for free. Setup is two steps: deploy
the Worker from `@michaeldwan/rotta-worker`, and connect your agents. Neither
needs a clone of this repo.

To deploy, you need [Node](https://nodejs.org) 24, [pnpm](https://pnpm.io),
git and a Cloudflare account. To connect, you need Claude Code, Codex, pi or
another MCP client, on macOS or Linux. The `rotta` CLI that connects them
doesn't need Node.

<details>
<summary><strong>Fastest path: paste this into your agent</strong></summary>

Open your agent in a new empty directory (for example `~/rotta-deployment`) and
paste:

```text
Set up rotta on my Cloudflare account and help me connect my agent, following https://github.com/michaeldwan/rotta/blob/main/skills/rotta-cloudflare-setup/SKILL.md. Ask me for my Worker name, hostname, and allowed email addresses first, and get my approval before making any change to my Cloudflare account or local agent config.
```

</details>

### 1. Deploy the server

A deployment is one Cloudflare Worker at a hostname you choose, sitting behind
Cloudflare Access so only the email addresses you list can sign in. Everyone on
your allowlist can read and write every project on that deployment.

- **What you need:** Zero Trust and R2 enabled on your Cloudflare account, plus
  a hostname (a subdomain on a domain you already have there, or a free
  `workers.dev` address).
- **What it costs:** Free. rotta fits within Cloudflare's free plans. Enabling
  Zero Trust and R2 walks you through a $0 checkout.
- **How to set it up:** Your deployment is a small 6-file repo of your own that
  depends on `@michaeldwan/rotta-worker`. Use the agent prompt above (backed by
  [skills/rotta-cloudflare-setup/SKILL.md](https://github.com/michaeldwan/rotta/blob/main/skills/rotta-cloudflare-setup/SKILL.md)),
  or do it by hand with the [Cloudflare guide](docs/cloudflare.md).

<details>
<summary><strong>Or try it locally first (no Cloudflare account)</strong></summary>

Create the 6-file deployment repo from
[step 1 of the Cloudflare guide](docs/cloudflare.md#1-create-the-deployment-repo),
then skip Access and the deploy. Give local dev an email to sign requests in as
and start the Worker:

```sh
echo 'ROTTA_DEV_EMAIL=you@example.com' > .dev.vars
pnpm exec cf dev --mode dev
```

Or paste this into your agent in an empty directory:

```text
Create a local-only rotta deployment repo following step 1 of https://github.com/michaeldwan/rotta/blob/main/docs/cloudflare.md#1-create-the-deployment-repo, set ROTTA_DEV_EMAIL in .dev.vars, and start it with `pnpm exec cf dev --mode dev`. Skip Cloudflare Access and do not deploy.
```

The dashboard runs at `http://127.0.0.1:8787/` and MCP at
`http://127.0.0.1:8787/mcp` with no sign-in. Connect your agents below with
`rotta setup --url http://127.0.0.1:8787`.

</details>

### 2. Connect your agents

Install the `rotta` CLI and run setup once on each machine, with your
server's hostname:

```sh
curl -fsSL https://raw.githubusercontent.com/michaeldwan/rotta/main/install.sh | sh
rotta setup --url https://rotta.example.com
```

If your shell then says `command not found: rotta`, `~/.local/bin` isn't on
your `PATH` yet, as on a new Mac. Add it, then run setup again:

```sh
echo 'export PATH="$HOME/.local/bin:$PATH"' >> ~/.zshrc
export PATH="$HOME/.local/bin:$PATH"
```

The CLI is a single binary. The install script downloads it from the latest
GitHub release, checks its checksum, and links `~/.local/bin/rotta` to it. You
can also install it with `npm install -g rotta`,
`mise use -g github:michaeldwan/rotta`, or a download from the
[latest release](https://github.com/michaeldwan/rotta/releases/latest).

Setup saves the server's URL, signs you in through Cloudflare Access in your
browser with an email your Access policy allows, and connects each of Claude
Code, Codex and pi it finds on your `PATH`. It prints a line for each agent
saying what it did, and what to do next. Then every session, in any
directory, reaches your server.

Each agent works in a project. In a repo, the project is named after its
`origin` remote unless you pick another name. The agent creates a project
with `create_project` when you ask it to.

#### Claude Code

Setup installs the `rotta@rotta` plugin from this repo's marketplace. The
plugin starts rotta's MCP server and adds the `/rotta:*` commands.

Restart Claude Code. `claude mcp list` should show `plugin:rotta:rotta` as
connected; in a session, `/mcp` shows it too. Then start Claude Code in a repo
and run `/rotta:plan`.

#### Codex

Setup registers rotta's MCP server with `codex mcp add rotta`, and installs
the `rotta@rotta` plugin for the `$rotta:*` skills.

Start a new Codex thread. `codex mcp list` should show a `rotta` server. Then
start Codex in a repo and run `$rotta:plan`.

#### pi

Setup installs the `@michaeldwan/pi-rotta` extension with `pi install`. The
extension starts rotta's MCP server and adds the `/rotta-*` commands.

Start a new pi session, or run `/reload` in one. `pi list` should show
`npm:@michaeldwan/pi-rotta`. The extension adds the server itself, so
`pi mcp list` doesn't show it. Then start pi in a repo and run `/rotta-plan`.

#### Any other MCP client

A client with no rotta plugin, such as Claude Desktop or your own agent, can
start rotta's MCP server over stdio. Name the directory it loads skills from:

```sh
rotta setup generic --skills-dir ~/.my-agent/skills
```

Setup installs the `rotta-plan`, `rotta-execute` and `rotta-triage` skills
there, and prints the server entry to add to the client's MCP config, with
your own path:

```json
{
  "mcpServers": {
    "rotta": {
      "type": "stdio",
      "command": "/Users/you/.local/share/rotta/bin/rotta",
      "args": ["mcp", "--harness", "generic"],
      "env": { "ROTTA_PROJECT": "acme/web" }
    }
  }
}
```

The server takes its project from the directory the client starts it in, as
it does in a repo. A client may start it somewhere else, so name the project:
set `ROTTA_PROJECT` in the entry's `env`, as above, or have the agent pass a
`project` argument on each call. A call that needs a project and has none is
refused, with the fix.

Restart the client, then use the `rotta-plan` skill, or the server's
`planning` MCP prompt.

#### Check and fix the connection

```sh
rotta status
rotta doctor
```

`rotta status` shows what the current directory is connected to: the server
and whether it answers, your sign-in, the project, and each agent's rotta
integration. It changes nothing. `rotta doctor` runs more checks, says how to
fix each problem, and offers to fix the ones it can. `rotta doctor --fix`
fixes them without asking.

See [Connect agents](docs/connect-agents.md) for each way to install the CLI,
choosing projects, the config file, hooks, other MCP clients, and updates.

## Upgrade

A release updates the server and the tools on each machine. Upgrade the
server first, then each machine.

### 1. The server

In your deployment repo, pin the new worker, dry-run, and deploy:

```sh
pnpm add -E @michaeldwan/rotta-worker@latest
pnpm exec tsc
pnpm exec cf deploy --mode deploy --dry-run
pnpm exec cf deploy --mode deploy
```

Open `/_/health` on your server in a signed-in browser. It should report the
new version. Then commit `package.json` and `pnpm-lock.yaml`.

Migrations only go forward -- once the new build migrates a project, an older
build refuses it. See
[Update a deployment](docs/cloudflare.md#update-a-deployment) before rolling
back.

### 2. Each machine

```sh
# The CLI. If you installed it another way, upgrade it that way instead.
curl -fsSL https://raw.githubusercontent.com/michaeldwan/rotta/main/install.sh | sh

# The Claude Code, Codex and pi integrations
rotta setup

rotta --version
rotta doctor
```

Start new agent sessions afterwards. Running sessions keep the old version.

## Docs

| Task                                      | Guide                                    |
| ----------------------------------------- | ---------------------------------------- |
| Understand plans, tasks, notes, and goals | [How it works](docs/how-it-works.md)     |
| Deploy, configure, update, and back up    | [Cloudflare](docs/cloudflare.md)         |
| Connect Claude Code, Codex, pi, or others | [Connect agents](docs/connect-agents.md) |
| Find your way around the codebase         | [Architecture](docs/architecture.md)     |
| Report a vulnerability                    | [Security](SECURITY.md)                  |

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) to clone the repo and run rotta locally
with generated sample data, with no Cloudflare account.

## License

[MIT](LICENSE)
