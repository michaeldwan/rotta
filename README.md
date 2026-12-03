# things

things is a goal-oriented coordination system for coding agents.

It's a private MCP server on your Cloudflare account and a set of skills for
Claude Code, pi and Codex. You spend your attention on plans and outcomes
instead of being a meat proxy while agents build.

<!-- capture: a finished plan's page in the dashboard, before it's closed:
     the action bar, each goal with its verification and recorded result, and the
     steps and notes under it -->

## Why I built this

Agents can work toward a goal for hours or days, as long as the goal and the
way to verify it are well defined. Each part of things came from something that
kept going wrong when I tried to work that way.

**The agent and I disagreed about what done meant.** Unless I wrote down the
goal and its verification, the agent decided what correct was. So every plan states
its goals as an outcome and a verification, and I approve them before work
starts. Goals aren't implementation details -- they're what I got for the
tokens I burned.

**The agents that built weren't there when I worked out what I wanted.** I
start with a vague idea, and it gets sharp over a conversation the
implementors never see. So planning ends in a proposal: what gets built,
what's out, the goals and their verifications. That's the only part I need to read.
Then a fresh session reads the filed plan and tells me what it would build,
which catches my ambiguities before the build instead of during it.

**One step at a time was too slow.** So planning orders the work so
independent steps run in parallel, with as few points as possible where
everything waits on one step.

**The plan changed once the build started.** Implementors file notes or stop
and hand back, and the plan gets adjusted and more sessions start. How the
goals get met can change. The goals don't.

**Then the runs got long enough that context became the problem.** One session
can't hold a day of work. So a coordinator session oversees the run, and the
heavy work and the verification go to focused sessions. They talk to each
other through things: the plan, its state and the notes live on the server,
not in any one session's context.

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

A dashboard shows you all of it, with what needs you first.

### The workflow

You start with something you want and end with it built and verified. There
are three phases.

- **Plan.** Give this your full attention. It's where a vague idea becomes
  goals and a plan to reach them, and where you and the agent agree on exactly
  what your tokens are buying.
- **Execute.** Hands off. Agents build for hours or days until the goals are
  verified, and you're free to work on something else or go to sleep. If the
  plan needs to change, they adapt. If a goal needs to change, they stop and
  wait for you.
- **Review.** Come back and try what was built. Does it work the way you
  imagined? Is what you asked for what you wanted? Then call it good, or go
  back to planning for what you want now. Some work needs none of this: if the
  goal was "the dependency is at version 5", it's done or it isn't.

#### Plan

Start with something you want, however vague, and talk it through with your
agent. It can begin from a bug report, an issue or a note from the inbox. When
it has some shape, run `/things:plan`. The agent takes what the conversation
settled and proposes the whole plan back to you: what gets built, what's left
out, and the goals. Each goal is an outcome and a way to verify it:

```
1. Visitors can sign up from the landing page.
   Verification: run the site locally, submit the form with a new address,
   and see the address in the subscribers table.
```

You go back and forth until the goals say what you expect, then approve, and
the plan is filed. A fresh agent that never saw your conversation reviews it
for gaps and verifications that can't run, while they're still cheap to fix.

<!-- capture: a /things:plan session ending in approved goals -->

#### Execute

Run `/things:execute T12`. The session you ran it in coordinates: independent
tasks build in parallel, each by its own agent, and when they're done it runs
the project's checks and then every goal's verification.

It adds and reorders tasks as the work takes shape, and fixes what agents
notice inside the plan's scope. It doesn't change your goals. If one needs to
change, it stops and waits for you.

<!-- capture: the dashboard mid-run, tasks claimed and landing -->

#### Review

The plan comes back with every goal verified and the result recorded:

```
1. Visitors can sign up from the landing page.
   Achieved: submitted a new address on the local site and found it in the
   subscribers table.
```

The run also leaves notes on things it chose not to act on. For each one, you
choose:

- **Fix it now**, if it's small and doesn't change a goal.
- **Add it to this plan**, as a new task that runs before you ship.
- **Move it out** to the inbox as separate work.
- **Drop it**, with a reason.

When you call it good, you ship it and close the plan.

<!-- capture: the Needs you view with a plan ready for review -->

## Get started

You need [mise](https://mise.jdx.dev) and one of Claude Code, pi or Codex.

### Try it on your machine

```sh
git clone https://github.com/michaeldwan/things ~/src/things
cd ~/src/things
mise settings experimental=true   # dependencies install through mise's deps
mise install
mise run worker-dev               # dashboard at http://127.0.0.1:8787
```

This runs the same Worker locally with sample projects, so you can click
around before deploying anything. There's no sign-in on your machine.

### Run it on Cloudflare

A deployment is a small repo of your own that links things and deploys it to
your account behind Cloudflare Access. Ask your agent to follow
`skills/things-cloudflare-setup/SKILL.md`, or use the
[Cloudflare guide](docs/cloudflare.md).

### Connect your agents

Point your agent at the server, with your hostname or the local one:

```sh
export THINGS_MCP_URL=http://127.0.0.1:8787/mcp
```

<details>
<summary><strong>Claude Code</strong></summary>

```sh
claude plugin marketplace add ~/src/things
claude plugin install things@things
```

</details>

<details>
<summary><strong>pi</strong></summary>

```sh
pi install ~/src/things/harness/pi
```

</details>

<details>
<summary><strong>Codex</strong></summary>

```sh
cd ~/src/things
scripts/install-codex
codex mcp login things
```

</details>

Then run `/things:plan` in a repo. In pi it's `/things-plan`, and in Codex
`$things:plan`. [Connect agents](docs/connect-agents.md) covers sign-in,
updates and choosing a project.

## Docs

| Task                                     | Guide                                    |
| ---------------------------------------- | ---------------------------------------- |
| Understand plans, tasks, notes and goals | [How it works](docs/how-it-works.md)     |
| Deploy, update, back up and restore      | [Cloudflare](docs/cloudflare.md)         |
| Connect Claude Code, pi or Codex         | [Connect agents](docs/connect-agents.md) |
| Find your way around the code            | [Architecture](docs/architecture.md)     |
| Report a vulnerability                   | [Security](SECURITY.md)                  |

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md).

## License

[MIT](LICENSE)
