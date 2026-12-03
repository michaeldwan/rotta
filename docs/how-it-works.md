# How it works

things keeps a project's work as a tree of plans, tasks and notes on a
server. Agents read and write it over MCP, and you watch and steer it from the
dashboard. Everything below follows one piece of work from idea to merge:
adding an email signup form to a landing page.

## Things

Everything in a project is a thing, and there are three kinds.

- **Plan.** Work with goals -- a description of what done means and how to
  verify it. A plan can hold tasks, notes and other plans.
- **Task.** One piece of agreed work. A task always sits under a plan or
  another task.
- **Note.** Something someone noticed that nobody has agreed to do yet: a
  bug, an idea, a question. A note never shows up as ready work; to act on
  one, it becomes a task or a plan.

Every thing has a title, a body in Markdown, comments, and a status: `open`,
`done` or `canceled`. Ids are plain numbers, counted per project and never
reused. The dashboard writes them as `T12`.

Here's the signup work once it's planned:

```
T12  plan  Email signup on the landing page
├─ T13  task  Store subscribers
├─ T14  task  Subscribe endpoint            (after T13)
└─ T15  task  Signup form on the landing page
```

A plan inside a plan is for work that could have been asked for and verified
on its own. If the signup also needed a new email provider set up from
scratch, that might be its own plan under plan 12, with its own goals.

### Where a thing stands

Besides its status, every open task and plan has a frontier -- where it stands
right now. things works it out from the tree on every read.

- **Ready** means nothing is in the way and an agent can start it.
- **Blocked** means something is, and the thing says what. It might be waiting
  on another thing that has to finish first, on work under it that's still
  open, on a plan above it whose goals you haven't approved, or, for a plan,
  on having no goals at all. Each reason names the thing or goal to deal with.
- **Reviewable** is for plans only: the work under it is closed and every
  goal is achieved, so it's waiting for you.

A plan whose work is all closed but whose goals haven't been verified yet
reads ready -- verifying its goals is the work left. The dashboard calls that "Built,
goals not checked."

In the tree above, task 13 and task 15 are ready, and task 14 is blocked until
task 13 is done. Plan 12 is blocked on its open tasks.

A note's frontier is just open. An open note under a plan never holds the
plan up, so a plan can reach reviewable with notes still open under it. Those
notes are what you go through in review.

Canceling a plan or task cancels the open tasks and plans under it too, with
a comment on each saying why. Notes under it stay open.

## Goals

A goal is an outcome plus a verification. The outcome says what will be true
when the work is done. The verification says what to run or look at to see
that it holds. Plan 12 has two:

```
1. Visitors can sign up from the landing page.
   Verification: run the site locally, submit the form with a new address,
   and see the address in the subscribers table.

2. Signing up twice with the same address keeps one subscriber.
   Verification: submit the same address twice locally; the table has one row
   for it and the page thanks the visitor both times.
```

Goals start out declared and need approval before anything under the plan can
start. You approve the top plan's goals when you agree to the plan. The
reviewer that checks the plan approves the goals of any plans nested inside
it. A goal can also be rejected with a reason, which sends it back for
rework.

Approval belongs to the exact text you approved. If anyone edits a goal's
outcome or verification, the goal goes back to declared and the plan is
blocked again until it's approved. Putting the text back the way it was
restores the approval.

After the work is built, an agent runs each goal's verification and marks the
goal achieved or unmet, with evidence: what it ran and what it saw. A goal
whose verification fails, or can't be run, is unmet. A plan can't close as done until
every goal is achieved. Marking a goal unmet on a plan that's already done
reopens the plan.

Every approval, rejection and mark records who made it, when, and the reason
or evidence, so the dashboard shows the history of each goal.

## Context

Agents start every session knowing nothing, so whatever a task needs has to
be written down somewhere it can reach. In things that's the plan above it.
An agent picking up a task reads the task and then everything above it --
their bodies, comments and links -- before it writes any code.

So a decision goes on the plan once. Plan 12's body says the endpoint stores
addresses lowercased and that no email is sent yet. Tasks 13, 14 and 15 each
read that when they start, and so does any task added later. A comment on the
plan works the same way: write "use the existing `db.ts` client" on plan 12
mid-run, and every task that starts after that sees it.

## Links

Things connect with links, and two kinds shape the work:

- **Parent.** "Task 14 is under plan 12." This is what makes the tree. A
  thing can have more than one parent, and it's held up if any of them is.
- **Blocks.** "Task 13 blocks task 14": task 13 has to finish before task 14
  can start.

Tasks under a plan with no blocks link between them get built at the same
time. That's why planning splits tasks so they don't edit the same files, and
adds a blocks link where one really has to wait for another.

Three more kinds record a relationship without holding anything up:
relates to, duplicate of, and supersedes. A note moved out of a plan during
review keeps a relates-to link back to it, for instance.

## The workflow

Work moves through three phases: plan, execute and review.

### Plan

Talk the idea through with your agent as long as you like. Nothing gets filed
until you ask for a plan. If the idea isn't ready to become work, it can stay
a note.

When it is, run `/things:plan` and say what you want. In pi it's `/things-plan`, and in
Codex `$things:plan`; the same goes for execute and triage below.

The agent comes back with a whole proposal in one message, built from what
you've already settled in the conversation:

```
Purpose: visitors can leave their email on the landing page, and we keep
it. No emails get sent yet.

In scope: the form, an endpoint, a table. Out: confirmation emails,
unsubscribe, the admin view.

Tasks:
- Store subscribers: a subscribers table, addresses unique and lowercased
- Subscribe endpoint: POST /api/subscribe (after the table)
- Signup form: on the landing page, posting to the endpoint
  (in parallel with the other two)

Goals:
1. Visitors can sign up from the landing page.
   Verification: submit the form locally and see the address in the table.
2. Signing up twice keeps one subscriber.
   Verification: submit the same address twice; one row, thanks both times.

My call: a duplicate signup shows the same thanks message, rather than
an "already subscribed" error.
```

It makes the calls itself. Where something you'd see has more than one
reasonable answer, it picks one and marks it as its call so you can push back
on it. It only asks a question first when your request could mean two very
different plans.

You reply with changes and it revises, showing what changed. When you agree,
it files the plan, its tasks and their links in one write, and approves the
goals with "approved in conversation." If an open note already described this
work, that note becomes the plan.

Then a fresh agent that never saw your conversation reviews what was filed.
It asks whether a stranger could build each task from the plan and the repo
alone, whether the goals together deliver what you asked for, and whether
each verification can actually be run once the work is done. It fixes what it finds
and approves the goals of any nested plans. A fix that only rewords one of
your goals gets approved again. A fix that would change what a goal means
comes back to you.

Planning ends with the plan's id, and the plan's first tasks are now ready.

### Execute

Run `/things:execute T12`. You can give it several plans or tasks at once.

Before claiming anything, the agent reads every goal and confirms it'll be
able to run each verification once the work is done -- that it has the access
and environments they need. If a verification can't work, it stops and tells
you before building anything.

Then it claims every ready task and starts them all at once. Each task gets
its own git worktree on a new branch off the run's branch, and a fresh
subagent working only in that worktree. The subagent reads the task and
everything above it, builds the change, runs the project's checks until they
pass, and reports back. It doesn't close anything. A single task with nothing
else running may be built by the agent itself.

As each task reports, the agent commits its work, merges the branch back into
the run's branch, resolves any conflicts, removes the worktree and closes the
task. Then it asks for whatever is ready now and starts it, without waiting
for the other tasks. When task 13 lands, task 14 starts. When a nested plan's
work has merged, the agent verifies that plan's goals and fixes anything
unmet before moving on.

Subagents write down what they notice that's outside their task, as notes
under the plan. Say the form's subagent files these two:

```
T12  plan  Email signup on the landing page
├─ T13  task  Store subscribers                  done
├─ T14  task  Subscribe endpoint                 ready
├─ T15  task  Signup form on the landing page    done
├─ T16  note  Endpoint keeps trailing spaces in addresses
└─ T17  note  Landing page has no privacy policy link
```

The agent goes through the open notes at the start, after each merge, and
again at the end. Note 16 is a defect inside the plan's scope, so it becomes
a task under plan 12 and gets fixed in this run. Note 17 is new work nobody
agreed to, so it stays a note, with the reason it was left recorded. A note
that later work already settled gets closed with the evidence.

The agent can add, cancel and reorder tasks as the work needs. It never edits
a goal. If a goal turns out to be wrong, or a note needs a decision that would
change what you agreed to, it asks you and keeps going on anything that
doesn't depend on the answer. If nothing left can be worked, it stops and
tells you exactly what's in the way: which things are blocked and on what, or
which agent holds the rest and when its claims expire.

When every task is done, the end pass runs over everything the run changed:

1. One more pass over the open notes, finishing anything in scope.
2. The project's own checks: tests, lint, build, whatever the repo declares.
3. Each goal's verification, marked achieved or unmet with evidence.

Anything that fails gets fixed and the pass repeats. The results go on the
plan as a comment. A task you gave to execute closes now. A plan stays open
for you, and since its work is closed and its goals achieved, it reads
reviewable.

You can add your own instructions to a run with two prompts. `after_task`
runs in each subagent after its checks pass, and `after_run` runs once at the
end, after the checks and goals are settled. Either can be any instruction; a
code review is the usual one. Findings get fixed, and the checks run again
afterwards -- and the goals are verified again too, after `after_run`.

Subagents run on one of three model tiers: standard by default, large for
hard work and small for mechanical work. A tier that isn't set uses the
session's model. The tiers and both prompts are set in your deployment's
config, and can differ per agent -- see [Cloudflare](cloudflare.md) for how.

### Review

Ask your agent to review plan 12 with you. It reads the plan and everything
still open under it. Try the thing yourself, then go through the notes the run
left. For each note you pick one of four things:

- **Fix it now.** A small correction that doesn't change a goal. The agent
  makes it and closes the note.
- **Make it more work on this plan.** The note goes back through planning
  with you and becomes a task or a nested plan under plan 12, then runs.
- **Move it out as separate work.** The note leaves the plan and keeps a
  relates-to link back to it. It shows up in the inbox for later.
- **Drop it.** The note closes as canceled with the reason.

For the signup, note 17 about the privacy policy link moves out as separate
work. If you'd rather have duplicates show "you're already subscribed," that
changes a goal, so it goes through planning and runs again.

Whenever review changes the code, the project's checks and every goal's
verification run again. When you're happy, you merge or ship it yourself, and the plan
closes as done -- from the dashboard, or by telling your agent.

## Capture and the inbox

Capturing a note is one call, and any agent can do it mid-task. You can do it
from the dashboard too. A note filed under a plan stays with that plan. A note
with no parent goes to the inbox, the project's pile of loose ideas.

When you later plan the work a note describes, the note itself becomes the
plan or task, keeping its history.

`/things:triage` goes through the backlog with you: what's ready, what's
stuck, what's in the inbox, what nobody has touched in two weeks, and what
looks like a duplicate. It reads each thing before judging it, groups related
ones, and brings you one group at a time with what it recommends doing. It
only makes the changes you accept, and it deletes only what you name, since a
delete can't be undone.

## Claims

A claim marks a thing as taken, so two agents don't build the same task.
That matters once you run more than one agent at a time, or work from more
than one machine.

An agent claims work and gets a token back. Every call it makes with that
token keeps all its claims alive, and a claim expires 30 minutes after the
last one. Claimed things drop out of the ready list. If an agent crashes or
its session ends, its work goes back on the list half an hour later.

An executor never starts work another agent holds. You can free a stuck
claim sooner from the dashboard.

Everything else still goes through on a claimed thing: anyone can comment on
it or file a note under it.

## Projects

A project is its own set of things. By
default each repo gets a project named after it, created when the first thing
is filed. Several repos can share one project -- a web app and its API, say
-- by naming the same project in each; [Connect agents](connect-agents.md) covers the setup.
Project names can have slashes, like `acme/web`.

Every change records who made it: the signed-in user, the machine, the agent,
the model and the session, whichever are known. Changes you make on the
dashboard record you. So on plan 12 you can see which machine and agent last
changed each task, who wrote each comment, and who approved each goal.

## The dashboard

The dashboard is at your server's address. It shows each project live,
updating as agents work.

The sidebar has six views:

- **Needs you**: the plans only you can move -- ones to review and close,
  goals to approve, and plans with no goals.
- **Claimed**: what agents hold right now, and for how long.
- **Ready**: what can start now, with the command to hand it to an agent.
- **Plans**: every open plan as a tree.
- **Inbox**: notes with no parent.
- **Recent**: whatever changed last.

Opening a thing shows its goals with their history, the work under it as an
outline in the order it'll be built, its links, body and comments. The graph
(`G`) draws a plan's things and the links between them, so you can see what
blocks what. `⌘K` searches titles and ids, and `?` lists every key.

From the page you can approve goals, close a reviewed plan, reopen something,
comment, capture a note, task or plan (`C`), move notes from the inbox under a
plan, turn a note into a task, cancel things, and release a stuck claim.
Closing a plan with open notes left under it moves them to the inbox. A close
or cancel can be undone from the toast, unless it also closed things under
it. Undoing a plan's close reopens the plan and leaves its notes in the inbox. If a thing's status changed after
your page loaded, your change is refused and nothing is written.

Things with a body get a short generated summary of one to three sentences,
shown in lists and to agents reading the things above their task. A summary
disappears as soon as the title, body or a goal's outcome changes, until a
new one is written. [Cloudflare](cloudflare.md) covers choosing the model
that writes them.
