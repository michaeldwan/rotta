# How it works

rotta stores a project's work as a tree of plans, tasks, and notes on a server.
Agents read and write it over MCP; you watch and steer it from the dashboard.
This guide follows one piece of work from idea to merge: adding an email signup
form to a landing page.

## Plans, tasks, and notes

A project holds three kinds of items:

- **Plan.** Work with goals: a description of what done means and how to
  verify it. A plan can hold tasks, notes, and nested plans.
- **Task.** One piece of agreed work. A task always sits under a plan or
  another task.
- **Note.** Something someone noticed that nobody has agreed to do yet: a bug,
  an idea, a question. A note never shows up as ready work; to act on one, turn
  it into a task or a plan.

Each has a title, a Markdown body, comments, and a status (`open`, `done`, or
`canceled`). IDs are plain numbers, counted per project and never reused; the
dashboard displays them as `T14`.

Here is the signup work once planned:

```
T14  plan  Add landing page email signup
├─ T15  task  Add subscribers table migration
├─ T16  task  Implement POST /api/subscribe with IP rate limit   (after T15)
├─ T17  task  Build signup form on the landing hero
└─ T18  task  Add end-to-end test for signup and rate limiting   (after T16, T17)
```

Use a nested plan when a sub-piece could have been asked for and verified on
its own. If the signup also needed a new email provider set up from scratch,
that could be a plan under `T14` with its own goals.

### Ready, blocked, and reviewable

Besides its status (`open`, `done`, or `canceled`), rotta computes where every
open task and plan stands from the tree on every read:

- **Ready:** nothing is in the way; an agent can start it now.
- **Blocked:** something is in the way, and the item says what: another task or
  plan that must finish first, open work underneath it, an ancestor plan with
  unapproved goals, or (for a plan) having no goals yet. Each reason names the
  exact blocker or goal to deal with.
- **Reviewable:** plans only. All work under it is closed and every goal is
  achieved, so it is waiting on you.

A plan whose tasks are all closed but whose goals haven't been verified yet
reads **ready**, because verifying those goals is the work left. The dashboard
labels that "Built, goals not checked."

In the tree above, `T15` and `T17` are ready, `T16` is blocked on `T15`, `T18`
is blocked on `T16` and `T17`, and `T14` is blocked on its open tasks.

Open notes never hold up a plan, so a plan can become `reviewable` with notes
still open underneath. Those notes are what you go through in review.

Canceling a plan or task cancels the open tasks and plans beneath it too, with
a comment on each saying why. Notes underneath stay open.

## Goals

A goal pairs an **outcome** (what will be true when done) with a
**verification** (what to run or check to prove it). `T14` has two:

```
1. Visitors can sign up from the landing page.
   Verification: run the site locally, submit the form with a new address,
   and see the address in the subscribers table.

2. Invalid addresses and repeated bursts are rejected cleanly.
   Verification: submit a malformed address for inline validation, then send
   6 rapid POSTs and confirm 429 with a Retry-After header.
```

Goals start out **declared** and must be **approved** before any work under the
plan can start:

- You approve the top plan's goals when you agree to the plan.
- The reviewer that checks the plan approves the goals of any nested plans.
- A goal can also be **rejected** with a reason, sending it back for rework.

Approval is bound to the exact text you approved. If anyone edits a goal's
outcome or verification, it drops back to `declared` and blocks the plan until
re-approved. Restoring the exact text restores the approval.

After the work is built, an agent runs each goal's verification and marks it
**achieved** or **unmet** with evidence (what it ran and what it observed). A
verification that fails or can't run is marked `unmet`. A plan can't close as
`done` until every goal is `achieved`, and marking a goal `unmet` on a closed
plan reopens it.

Every approval, rejection, and verification records who made it, when, and the
reason or evidence, so the dashboard shows each goal's full history.

## Context

Agents start every session with a blank slate, so anything a task needs has to
live somewhere it can read. In rotta, that's the plan above it. An agent
picking up a task reads the task and every ancestor above it (their bodies,
comments, and links) before writing any code.

Put shared decisions on the plan once. `T14`'s body says addresses are stored
lowercased and no confirmation email is sent yet, so `T15`, `T16`, `T17`,
`T18`, and any task added mid-run all inherit that context automatically.
Comments work the same way: add "use the existing `db.ts` client" to `T14`
mid-run, and every task starting after that sees it.

## Links

Two link types shape execution order:

- **Parent** (`T16` under `T14`): builds the tree. A task, plan, or note can
  have multiple parents, and a task or plan is held up if any parent is
  blocked.
- **Blocks** (`T15` blocks `T16`): `T15` must finish before `T16` can start.

Tasks under a plan with no `blocks` link between them build in parallel. That's
why planning splits tasks along separate files and adds `blocks` links only
where order truly matters.

Three informational link types record relationships without blocking anything:
`relates_to`, `duplicate_of`, and `supersedes`. For example, a note moved out
of a plan during review keeps a `relates_to` link back to that plan.

## The workflow

Work moves through three phases: **plan**, **execute**, and **review**.

### Plan

Talk the idea through with your agent as long as you want. Nothing is filed
until you ask for a plan. If an idea isn't ready yet, leave it as a note.

When it's ready, run `/rotta:plan` and describe what you want. (In pi it's
`/rotta-plan`, and in Codex `$rotta:plan`; the same naming applies to execute
and triage below.)

The agent proposes the whole plan in one message, built from what you already
settled in conversation:

```
Plan: Add landing page email signup

Purpose: visitors can leave their email on the landing hero and we store
it. Out of scope: double opt-in emails, unsubscribe, admin UI.

Tasks:
1. Add subscribers table migration (unique lowercased email)
2. Implement POST /api/subscribe (after 1)
3. Build signup form on the landing hero (in parallel with 1, 2)
4. Add end-to-end test for signup (after 2, 3)

Goals:
1. Visitors can sign up from the landing page.
   Verification: run the site locally, submit the form with a new address,
   and see the address in the subscribers table.

My call: submitting an existing email returns 200 with the same thanks
message instead of an "already subscribed" error.
```

The agent makes reasonable calls itself and flags any user-facing choices under
"My call" so you can push back. It only asks a question up front if your
request could mean two genuinely different plans.

You reply with tweaks until it matches what you want. Here you ask it to also
rate-limit the endpoint by IP and reject malformed addresses. The agent adds
IP rate limiting to task 2, extends task 4 to test it, and adds the second
goal shown under [Goals](#goals). Once you agree, it files
the plan, tasks, and links in one write and approves the goals with "approved
in conversation." If an existing note already described this work, that note
becomes the plan.

Next, a **fresh agent** that never saw your conversation reviews what was
filed. It checks whether a stranger could build each task from the plan and
repo alone, whether the goals deliver what you asked for, and whether every
verification can actually run. It fixes gaps and approves nested plan goals.
Wording fixes on your goals are re-approved automatically; any change to a
goal's meaning comes back to you.

Planning ends with the plan's ID (`T14`), and its first tasks, `T15` and `T17`,
are ready.

### Execute

Run `/rotta:execute T14`. You can pass several plans or tasks at once.

#### Before building

Before claiming any task, the coordinator reads every goal and confirms it has
the access and environments needed to run each verification. If a verification
can't run, it stops and tells you before burning tokens on a build.

#### Parallel tasks and merging

The coordinator claims every ready task and starts them all at once:

- Each task gets its own **git worktree** on a new branch off the run's branch
  and a fresh subagent working only inside it. (A lone task with nothing else
  running may be built directly by the coordinator.)
- Each subagent reads its task and every ancestor above it, implements the
  change, runs the project's checks until green, and reports back without
  closing the task.
- As each task finishes, the coordinator commits its work, merges it into the
  run's branch (resolving conflicts), removes the worktree, closes the task,
  and immediately kicks off whatever just became ready: as soon as `T15`
  lands, `T16` starts.
- When a nested plan finishes, the coordinator verifies its goals and fixes
  anything unmet before moving on.

#### Notes and changes mid-run

Subagents record anything they notice outside their own task as notes under the
plan. Suppose the form's subagent files two notes:

```
T14  plan  Add landing page email signup
├─ T15  task  Add subscribers table migration                    done
├─ T16  task  Implement POST /api/subscribe with IP rate limit   ready
├─ T17  task  Build signup form on the landing hero              done
├─ T18  task  Add end-to-end test for signup and rate limiting   blocked
├─ T19  note  Footer newsletter box still points to the old Mailchimp URL
└─ T20  note  Double opt-in confirmation email is not wired up yet
```

The coordinator triages open notes at the start, after each merge, and at the
end:

- **`T19`** and **`T20`** are work nobody agreed to: the footer box isn't part
  of the signup form, and the plan left confirmation emails out of scope. Each
  stays a note with a recorded reason.
- A note reporting a defect inside the plan's scope, such as the endpoint
  keeping trailing spaces in addresses, would become a task under `T14` and
  get fixed in this run.
- Any note already resolved by later work is closed with evidence.

The coordinator can add, cancel, and reorder tasks freely, but it **never edits
a goal**. If a goal turns out to be wrong, or a note requires changing what you
agreed to, it asks you and continues working on anything independent. If
nothing else can proceed, it stops and tells you exactly what is blocked (or
which agent holds the remaining claims and when they expire).

#### Finishing up

Once every task is closed, the end pass runs over everything the branch
changed:

1. One final sweep over open notes, finishing anything in scope.
2. The project's own checks: tests, lint, build, whatever the repo declares.
3. Every goal's verification, marked `achieved` or `unmet` with evidence.

Anything that fails gets fixed and the pass repeats. Results are posted as a
comment on the plan. A standalone task passed to execute closes now; a plan
stays open and moves to **reviewable** until you accept the result.

#### Hooks and model tiers

You can customize execution, optionally per agent:

- **`after_task`** and **`after_run`** prompts inject extra steps (such as a
  code review) after each task's checks pass or once over the whole branch at
  the end. Any findings get fixed and checks (plus goals, after `after_run`)
  re-run. They're set in each machine's rotta config file, globally, per
  agent or per directory, and sent with its requests; see
  [Hooks](connect-agents.md#hooks).
- **Model tiers** (`small`, `standard`, `large`) route mechanical, routine, and
  hard subagent tasks to different models. Unset tiers use the session's model.
  They're set in your deployment's [`config`](cloudflare.md#config).

### Review

The agent that ran the plan reports what you can now do and recommends what to
do with each leftover note. Try what was built yourself, then answer. Any
agent can pick the review up later: ask it to review `T14` with you. For each
note, pick one:

- **Fix it now:** a small tweak that doesn't change a goal; the agent makes it
  and closes the note.
- **Add it to this plan:** goes back through planning, becomes a task or nested
  plan under `T14`, and runs.
- **Move it out:** leaves `T14` into the inbox for later, keeping a
  `relates_to` link back to `T14`.
- **Drop it:** closes as `canceled` with a reason.

For the signup plan, `T19` (the footer box's old Mailchimp URL) is a one-line
change, so the agent fixes it now. `T20` (the double opt-in email) moves out as
separate work. If you decide a malformed address should be rejected by the
server with an error page instead of inline in the form, that changes goal 2,
so it goes back through planning and re-runs.

Whenever review changes code, the project's checks and every goal's
verification run again. When you're happy, merge or ship the branch yourself
and say so. The agent asks for a decision on any note you haven't settled, then
closes the plan. With no notes left, it closes the plan on your word. You can
also close it from the dashboard.

## Capture and the inbox

Any agent can file a note mid-task in one call, and you can capture one from
the dashboard (`C`). Notes filed under a plan stay with that plan; notes with
no parent land in the **inbox**, your project's pile of loose ideas. When you
later plan that work, the note itself converts into the plan or task and keeps
its history.

`/rotta:triage` walks through your backlog with you: what's ready, stuck, in
the inbox, untouched for two weeks, or looks like a duplicate. It reads each
item before judging it, groups related ones, and presents a few groups per
turn, each with a recommendation. It only applies changes you accept and only deletes what
you explicitly name (deletion can't be undone).

## Claims

A claim marks a task or plan as taken so two agents don't build the same work
when running in parallel or across machines.

Claiming returns a lease token that stays alive for **30 minutes** after the
agent's last call using it. Claimed items drop out of the ready list and return
automatically 30 minutes after an agent crashes or exits, or sooner if you
release the claim in the dashboard.

An executor never starts work another agent holds, though anyone can still
comment on claimed work or file notes under it.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="images/dashboard-execute-dark.png">
  <source media="(prefers-color-scheme: light)" srcset="images/dashboard-execute-light.png">
  <img width="760" alt="The rotta dashboard on Claimed with Claude Code and Codex holding separate tasks under the same plan, alongside approved goals, ready and blocked work, and an open note." src="images/dashboard-execute-light.png">
</picture>

*Claude Code and Codex holding separate tasks under the same plan in the Claimed view. The plan shown is `T6`, another plan in the signup example's project.*

## Projects

Each project is an isolated ledger. By default, a session in a git repo uses
the project named after its `origin` repository. An agent creates it with
`create_project` when you ask; a call naming a project the server lacks is
refused. Multiple repos (such as a web app and its API) can share one project,
and a directory with no repo can have one, by naming the project in your rotta
config file or the repo's git config. An agent can also pass a project on any
call. See [Connect agents](connect-agents.md#choose-a-project). Project names
can contain slashes, like `acme/web`.

Every write records who made it: signed-in user, machine, agent, model, and
session (whichever are known; dashboard writes record you). On `T14`, you can
see which machine and agent last touched each task, wrote each comment, or
approved each goal.

## The dashboard

The dashboard lives at your server's root URL and updates live as agents work.
The home page surfaces live claims across every project first, then orders
projects by live and recent activity, tucking quiet projects below.

Five views sit in the sidebar:

- **Activity:** the default view — what agents hold right now and what changed
  last, with **Claimed** and **Feed** filters at the top.
- **Needs you:** plans waiting on you to review and close, goals waiting for
  approval, and plans with no goals yet.
- **Plans:** every open plan as a tree, ordered by live subtree activity.
- **Ready:** what can start now, with the command to hand it to an agent.
- **Inbox:** notes with no parent.

Opening a plan, task, or note shows its goals and history, any work under it in
execution order, its links, body, and comments. Press `G` for the dependency
graph, `⌘K` to search titles and IDs, `C` to capture a note, task, or plan, and
`?` for all keyboard shortcuts.

From the dashboard you can approve goals, close or reopen items, comment,
organize inbox notes under a plan, convert notes into tasks, cancel work, and
release stuck claims. Closing a plan with open notes moves them to the inbox,
and single-item closes or cancels can be undone from the toast.

Plans, tasks, and notes with a body get a short generated summary (1–3
sentences), shown in lists and given to agents reading ancestor context.
Summaries refresh automatically whenever the title, body, or a goal's outcome
changes. See [Cloudflare](cloudflare.md#summarymodel) to pick the model that
writes them.
