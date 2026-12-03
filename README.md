# things

things is a goal-oriented task ledger that coordinates coding agents.

It's a private MCP server on your Cloudflare account and a set of skills for
Claude Code, pi and Codex. The server holds your plans, the goals each one has
to meet, and the tasks under them. You spend your attention on plans and
outcomes instead of being a meat proxy while agents build.

<!-- capture: a finished plan's page in the dashboard, before it's closed:
     the action bar, each goal with its verification and recorded result, and
     the tasks and notes under it. Needs a caption saying what it shows. -->

## Why I built this

Coding agents are very good at reaching a goal over hours or days, as long as
the goal and the way to verify it are well defined. In practice I kept running
into the same problems.

- **The agent and I didn't agree on what done meant.** If I hadn't written
  down the goal and how to verify it, the agent made its own call about what
  was correct, and I found out at the end. What I care about is the outcome
  I'm spending tokens on, not the implementation details, so that's what gets
  written down and agreed first.

- **The agents doing the building weren't part of the planning conversation.**
  I usually start with a vague idea and work out what I want by talking it
  through. The agents that build start fresh, so anything that didn't make it
  into the plan is lost to them. That's why a fresh session reviews the plan
  before anything is built.

- **Long runs drifted.** An agent that keeps the plan in its own context loses
  track of it after enough hours, and one session can't hold a day of work
  anyway. So the plan and its progress are stored on a server. One session
  coordinates and gives each task to a fresh session, and tasks that don't
  depend on each other run in parallel.

- **The plan changes during the build.** Agents find things nobody planned
  for. They file a note and the coordinator adjusts the plan, and it only
  stops for me if a goal has to change.

This is the tool that works for me. If you work the same way it may fit as it
is, and if you don't, copy it and change it.

## How it works

things is a server and a workflow that work together. The server holds the
work. The workflow is how you and your agents move it from an idea to
something built and verified.

### The server

Every agent you run, on any machine, connects to the same server. It holds:

- **Plans, tasks and notes.** A plan is the work toward something you want.
  Tasks are the pieces of a plan. Notes are things an agent or you noticed
  along the way. An agent given one task reads the plans above it too, so it
  knows what the work is for.
- **Goals.** Each plan has goals, and each goal pairs an outcome with a
  verification. A plan can't close until every goal is achieved.
- **What's ready.** Tasks can block other tasks, and the server works out
  which ones can start now.
- **Who's working on what.** Agents claim the task they're building and leave
  comments for each other, so many sessions can work one plan.

A dashboard shows you all of it, and puts what's waiting on you at the top.

### The workflow

The workflow has three phases.

- **Plan.** Give this your full attention. It's where a vague idea becomes
  goals and a plan to reach them, and where you and the agent agree on exactly
  what your tokens are buying.
- **Execute.** Hands off. Agents build for hours or days until the goals are
  verified, and you're free to work on something else or go to sleep. If the
  plan needs to change, they adapt. If a goal needs to change, they stop and
  wait for you.
- **Review.** Come back and try what was built. Does it work the way you
  imagined? Is it what you wanted, now that you can see it? Then call it good,
  or go back to planning for what you want now. Some work needs no review: if
  the goal was "the dependency is at version 5", it's done or it isn't.

#### Plan

Start with something you want, however vague, and talk it through with your
agent. It can begin from a bug report, an issue or a note you saved earlier.
When it has some shape, run `/things:plan`. The agent takes what the
conversation settled and proposes the whole plan back to you: what gets built,
what's left out, and the goals. Each goal is an outcome and a way to verify
it:

```
1. Visitors can sign up from the landing page.
   Verification: run the site locally, submit the form with a new address,
   and see the address in the subscribers table.
```

You go back and forth until the goals say what you expect, then approve. The
plan is filed on the server under an id like `T12`. A fresh agent that never
saw your conversation reviews it for gaps and verifications that can't run,
while they're still cheap to fix.

<!-- capture: a /things:plan session ending in approved goals -->

#### Execute

Run `/things:execute T12`. The session you ran it in coordinates. Tasks that
don't depend on each other build in parallel, each by a fresh agent in its own
git worktree, and the coordinator merges each one into the run's branch as it
finishes. When the tasks are done it runs the project's checks and then every
goal's verification. If one fails, it fixes the work and runs it again.

It adds and reorders tasks as the work takes shape, and fixes what agents
notice inside the plan's scope. It doesn't change your goals. If one needs to
change, it stops and waits for you.

The run commits its work to its branch and stops there. Landing or shipping it
is left to you.

<!-- capture: the dashboard mid-run, tasks claimed and landing -->

#### Review

When the run ends, the session reports what it did, and the plan shows up
under "Needs you" in the dashboard with every goal verified and the result
recorded:

<!-- capture: the Needs you view with a plan ready for review -->

```
1. Visitors can sign up from the landing page.
   Achieved: submitted a new address on the local site and found it in the
   subscribers table.
```

There's no command for this phase. Try what was built, then ask your agent to
go through the plan with you. The run leaves notes on things it chose not to
act on, and for each one you choose:

- **Fix it now**, if it's small and doesn't change a goal.
- **Add it to this plan**, as a new task that runs before you ship.
- **Move it out** of the plan, as separate work for later.
- **Drop it**, with a reason.

When you call it good, you merge or ship it yourself and close the plan.

## Get started

things runs on your own Cloudflare account, and it's free. Setting it up is
three things: clone this repo, deploy the server, and connect your agents.

You need [mise](https://mise.jdx.dev), git, a Cloudflare account, and one of
Claude Code, pi or Codex.

### Clone things

```sh
git clone https://github.com/michaeldwan/things ~/src/things
cd ~/src/things
mise settings experimental=true   # mise installs dependencies for each task, which it still calls experimental
mise install
```

Put the clone somewhere it can stay. Your deployment builds from it and the
agent integrations load from it.

### Deploy the server

A deployment is one Worker on your Cloudflare account, at a hostname you
choose. Cloudflare Access sits in front of it, so only the email addresses you
list can sign in. Everyone you let in can read and write every project on it.

**What you need.** Zero Trust and R2 turned on in your Cloudflare account, and
a hostname for the server. The hostname can be on a domain you already have on
the account, or a free workers.dev address.

**What it costs.** It's free. things runs within Cloudflare's free plans.
Turning on Zero Trust and R2 takes you through a checkout, and you aren't
charged for either.

**How to set it up.** The quickest way is to open your agent in the clone and
ask it to set up things on Cloudflare following
`skills/things-cloudflare-setup/SKILL.md`. It asks you before each change to
your account. To do it by hand, follow the
[Cloudflare guide](docs/cloudflare.md), which also covers updating, adding
people, and backups and restore. Either way you end up with a small repo of
your own, next to the clone, that holds your deployment's settings.

### Connect your agents

The integrations find your server through `THINGS_MCP_URL`. Add it to your
shell profile with your deployment's hostname, then open a new shell:

```sh
export THINGS_MCP_URL=https://things.example.com/mcp
```

Install the integration for your agent.

<details>
<summary><strong>Claude Code</strong></summary>

```sh
claude plugin marketplace add ~/src/things
claude plugin install things@things
```

Start Claude Code, run `/mcp`, choose `things` and sign in.

</details>

<details>
<summary><strong>pi</strong></summary>

```sh
pi install ~/src/things/harness/pi
```

Start pi in a repo, run `/mcp`, choose `things` and sign in.

</details>

<details>
<summary><strong>Codex</strong></summary>

```sh
cd ~/src/things
scripts/install-codex
codex mcp login things
```

Codex saves the URL when the script runs. To point it at another server, run
the script again with the new `THINGS_MCP_URL`.

</details>

Each agent signs in once, in your browser, with an email your Access policy
allows.

Now start your agent in a repo and run `/things:plan`. In pi it's
`/things-plan`, and in Codex `$things:plan`. Each repo works in its own
project on the server, named after the repo's `origin` unless you choose
another name. [Connect agents](docs/connect-agents.md) covers choosing a
project, checking the connection and updating.

## Docs

| Task                                     | Guide                                    |
| ---------------------------------------- | ---------------------------------------- |
| Understand plans, tasks, notes and goals | [How it works](docs/how-it-works.md)     |
| Deploy, update, back up and restore      | [Cloudflare](docs/cloudflare.md)         |
| Connect Claude Code, pi or Codex         | [Connect agents](docs/connect-agents.md) |
| Find your way around the code            | [Architecture](docs/architecture.md)     |
| Report a vulnerability                   | [Security](SECURITY.md)                  |

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). It covers running things on your
machine with sample data, with no Cloudflare account.

## License

[MIT](LICENSE)
