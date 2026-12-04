# rotta

rotta is a goal-oriented task ledger that coordinates coding agents.

It's a private MCP server on your Cloudflare account with integrations for
[Claude Code](https://github.com/anthropics/claude-code),
[pi](https://pi.dev), and [Codex](https://github.com/openai/codex). The server
holds your plans, the goals each one has to meet, and the tasks under them. You
spend your attention on plans and outcomes instead of acting as a meat proxy
while agents build.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/dashboard-review-dark.png">
  <source media="(prefers-color-scheme: light)" srcset="docs/images/dashboard-review-light.png">
  <img width="760" alt="The rotta dashboard on Needs you with a finished plan ready for review, showing verified goals with recorded results, completed tasks, and notes left for review." src="docs/images/dashboard-review-light.png">
</picture>

*A finished plan in the dashboard before closing: the Needs you queue on the left, and each goal's check and recorded result, completed tasks, and open notes on the right.*

## Why I built this

Coding agents are very good at reaching a goal over hours or days, as long as
the goal and how to verify it are well defined. In practice I kept hitting the
same four problems:

- **The agent and I didn't agree on what done meant.** Without a written goal
  and verification, the agent made its own call about what was right, and I
  found out at the end. What I care about is the outcome my tokens are buying,
  not the implementation details, so that's what gets written down and approved
  first.
- **The agents doing the building weren't in the planning conversation.** I
  usually start with a vague idea and sharpen it in conversation. Building
  agents start fresh, so anything that didn't make it into the plan is gone.
  That's why a fresh session reviews every plan before anything is built.
- **Long runs drifted.** An agent keeping the plan in its own context loses
  track after a few hours, and one session can't hold a full day of work
  anyway. Storing the plan and progress on a server lets one coordinator hand
  each task to a fresh session and run independent tasks in parallel.
- **The plan changes during the build.** Agents run into things nobody planned
  for. They file notes, the coordinator adjusts the tasks, and it only stops
  for me if a goal has to change.

This is the tool that works for me. If you work the same way it may fit as it
is; if you don't, copy it and change it.

## How it works

### The model

Every agent you run, on any machine, connects to the same server. It tracks:

- **Plans, tasks, and notes.** A plan is the work toward an outcome. Tasks are
  its pieces. Notes are bugs, ideas, or questions noticed along the way. Plans
  can nest inside plans, and every task reads the plans above it so the agent
  knows what the work is for.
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
recorded evidence for every goal (as in `T14` at the top of this page).

There's no command for this phase. Try what was built, then ask your agent to
walk through the plan with you. For any out-of-scope notes the run left behind,
like `T19` and `T20` in the screenshot above, pick one:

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

You need [Node](https://nodejs.org) 24, [pnpm](https://pnpm.io), git, a
Cloudflare account, and one of Claude Code, pi, or Codex.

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
  depends on `@michaeldwan/rotta-worker`. The fastest way is to have your agent
  do it: open an empty directory and ask it to set up rotta on Cloudflare
  following
  [skills/rotta-cloudflare-setup/SKILL.md](https://github.com/michaeldwan/rotta/blob/main/skills/rotta-cloudflare-setup/SKILL.md).
  It asks for approval before every change to your account. To set it up by
  hand, follow the [Cloudflare guide](docs/cloudflare.md).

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

The dashboard runs at `http://127.0.0.1:8787/` and MCP at
`http://127.0.0.1:8787/mcp` with no sign-in. Use that URL as `ROTTA_MCP_URL`
below.

</details>

### 2. Connect your agents

For **Claude Code** and **pi**, add your server's `/mcp` URL to your shell
profile and open a new shell (Codex reads its URL from `config.toml` instead):

```sh
export ROTTA_MCP_URL=https://rotta.example.com/mcp
```

Install the integration for your agent:

<details>
<summary><strong>Claude Code</strong></summary>

```sh
claude plugin marketplace add michaeldwan/rotta
claude plugin install rotta@rotta
```

Start Claude Code, run `/mcp`, choose `rotta`, and sign in.

</details>

<details>
<summary><strong>pi</strong></summary>

```sh
pi install npm:pi-rotta
```

Start pi in a repo, run `/mcp`, choose `rotta`, and sign in.

</details>

<details>
<summary><strong>Codex</strong></summary>

```sh
codex plugin marketplace add michaeldwan/rotta
codex plugin add rotta@rotta
```

Codex doesn't read `ROTTA_MCP_URL`. Add the server to `~/.codex/config.toml`
with your hostname:

```toml
[mcp_servers.rotta]
url = "https://rotta.example.com/mcp"
http_headers_helper = '"${CODEX_HOME:-$HOME/.codex}"/plugins/cache/rotta/rotta/*/scripts/project-header'
```

Then sign in:

```sh
codex mcp login rotta
```

With a custom `CODEX_HOME`, see
[Connect agents](docs/connect-agents.md#codex) for the one change the snippet
needs.

</details>

Each agent signs in once in your browser using an email your Access policy
allows.

Start your agent in a repo and run `/rotta:plan` (`/rotta-plan` in pi,
`$rotta:plan` in Codex). Each repo gets its own project named after its
`origin` unless you pick another name. See
[Connect agents](docs/connect-agents.md) for project selection, checking the
connection, and updates.

## Docs

| Task                                      | Guide                                    |
| ----------------------------------------- | ---------------------------------------- |
| Understand plans, tasks, notes, and goals | [How it works](docs/how-it-works.md)     |
| Deploy, configure, update, and back up    | [Cloudflare](docs/cloudflare.md)         |
| Connect Claude Code, pi, or Codex         | [Connect agents](docs/connect-agents.md) |
| Find your way around the codebase         | [Architecture](docs/architecture.md)     |
| Report a vulnerability                    | [Security](SECURITY.md)                  |

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) to clone the repo and run rotta locally
with generated sample data, with no Cloudflare account.

## License

[MIT](LICENSE)
