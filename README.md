# things

A task system your coding agents can actually be trusted to drive.

You hand work to agents. They lose the thread between sessions, close things that
were never verified, rediscover the same bug twice, and hand you a "ready" queue
that's half-blocked. The problem isn't the agents — it's that the place they
track work is a markdown file or a ticket system built for humans, with no notion
of what's actually pickable, what blocks what, or what "done" means.

The agent starts cold every session — no memory of the last one, no channel to the
agents working beside it. If the worker doesn't remember, the work-state can't live
in the worker: not in the conversation, not in one agent's head, not in a markdown
file the next agent has to read end-to-end before it knows which 5% mattered. It has
to live outside — in something queryable and structured that hands the agent exactly
what's relevant to the task in front of it, and nothing else. The conversation is
disposable; the store is what persists.

`things` is a local-first, queryable task store built for the agent first and the
human second — one SQLite database on your machine, no service, no account, no
cloud.

## The loop you drive by talking

The cycle is **capture → plan → execute → delivery review → land**. You're
present for two moments — planning and delivery review; the rest runs on its
own. `docs/WORKFLOW.md` is the full account; here's the shape.

```mermaid
flowchart LR
    capture["capture<br/>anything, zero friction"] --> plan["plan<br/>your intent → a plan"]
    plan --> execute["execute<br/>autonomous"]
    execute -->|"verification passes"| review["delivery review<br/>did it achieve your objective?"]
    review -->|"refine — normal, not failure"| plan
    review -->|"you call it good"| land["land<br/>wrap up, plan closed"]

    classDef you fill:#e8d44d22,stroke:#b89b00,stroke-width:2px
    classDef system fill:#4d9de022,stroke:#2b6cb0
    class plan,review you
    class capture,execute,land system
```

**Capture** costs one call, from you or an agent mid-task: a bug, an idea, a
friction. It lands as a note under the work it came from and waits — out
of the way, never lost.

**Plan** — you describe what you want. The agent shapes it into a plan: a parent
carrying one or more GOALS (an outcome fused to a walkable verification) and
child tasks that decompose the work, filed in one transaction. Then a *separate*
agent runs a plan review before you commit — could a cold agent ship every task
from the repo and the graph alone, with none of this conversation? If anything
load-bearing is still stuck in the chat, the plan fails and gets fixed.
Goals live on the plan; you approve them, and that's the one bar that stays fixed
while the work runs.

```console
$ things tree 7zs8pts6hy2wfkc7
{"id":"7zs8pts6hy2wfkc7","title":"Add email signup","status":"open","frontier":"blocked","type":"plan","children":[{"id":"b43emv36fckcrz2r","title":"Schema + migration","status":"open","frontier":"ready","type":"task","children":[]},{"id":"kvtvbw6xzcsx4fsk","title":"Signup endpoint","status":"open","frontier":"blocked","type":"task","children":[]},{"id":"tn2gcbvt9kxksr5g","title":"Confirmation email","status":"open","frontier":"blocked","type":"task","children":[]}]}
```

`frontier` is the derived read on each row — `ready`, `blocked`, or `reviewable`,
computed from goals, blockers, and open committed sub-work (`task` or `plan`).
Here the first task is `ready` and the rest wait on it.

**Execute** is autonomous. The agent picks the next pickable task, reads its full
context, does the work, and closes it on its own judgment — a step is not graded
on its own; what is graded is whether the plan holding it achieved its ask. Work
that could have been asked for on its own isn't a task at all — it's a nested plan
carrying that ask as its goals, walked against the artifact before it closes.
`things ready` only ever shows work that's genuinely pickable: nothing with an
unfinished blocker or an open committed-work child. Notes wait for
delivery review instead. The queue tells the truth. The loop only comes back to
you when it has to — a blocker outside the plan, or a spec too ambiguous to
execute — and each of those is a planning gap surfaced, not the loop failing.
A judgment only you can make isn't a third reason, because it isn't a goal at
all — goals are what an agent can walk. Yours happens at delivery review, with
the finished thing in front of you.

```console
$ things ready 7zs8pts6hy2wfkc7
{"id":"b43emv36fckcrz2r","title":"Schema + migration","status":"open","frontier":"ready","type":"task","unblocks":1}
```

When every task lands and the plan's goals are verified against what actually
shipped, the plan turns `reviewable` — that's the loop handing it back to you.

**Delivery review** — now you're looking at the finished thing, runnable and
inspectable. You judge it against what you meant, with any notes execution
surfaced on the table. Feedback that clarifies scope or intent *is* planning, so
refinement loops back through plan — one plan for the work, not a new one per
round.

**Land** — you call it good and put the work across the project's completion point:
a commit, a PR, a published draft. Crossing that line is always yours to trigger;
the tool won't close a plan over an unprocessed note.

To run an entire plan end-to-end without babysitting it, the local
`/things:execute` skill drives the loop autonomously inside an isolated
`git worktree` — implementing each ready task, running configured `after_task`
review prompts, committing the settled artifact, validating the combined final
diff, firing the configured `after_run` prompt once, walking the plan's goals
against what shipped, then stopping at `reviewable` for your sign-off and merge.
Create the worktree from your default-branch checkout (where `<branch>` is a short
name for this run):

```console
$ git worktree add -b <branch> ../<branch>
$ cd ../<branch>
```

Start the agent in that directory and run `/things:execute <id>`.

## Context rides the graph

A plan's body, decisions, and comments inherit down to every task under it —
so whoever picks up a task three levels deep reads them in the same call that
hands them the work.

```mermaid
flowchart TB
  PL["plan"] -->|child_of| T1["task"]
  PL -->|child_of| T2["task"]
  C>"comment — decision pinned up front,<br/>or context appended mid-flight"] -. attaches .-> PL
  C -. inherits down .-> T1
  C -. inherits down .-> T2
```

Pin "use a single table for this" to the plan, and the doer reads it without
anyone re-explaining it. And mid-flight an agent narrates what it learns by
*appending* a comment, never by editing the spec — so context accretes without
anyone corrupting a goal it's working toward.

## Where the attention goes

The discipline, in one line: **identify the value, define the outcome, diff the
world to make it happen.** Planning fixes a target — one or more GOALS, each an
outcome (the end state, true once it lands) fused to the verification that tests
it — and a first path to reach it. From there **the target holds still, the path
is free to reroute** as the work teaches you. You **verify the outcome, not
the implementation**, so the plan is free to change everything about *how*
without ever touching *what for*.

That's why planning is where you spend your attention, so execution needs almost
none. You nail the goal — what "done" and "correct" mean — up front, with fresh
agents attacking the plan until a cold reader could ship it from the repo and the
graph alone. Once the goal is fixed, the agent runs the loop unattended: it picks
the next pickable task, does it, and checks what shipped against the plan's
goals — no round trip through you. Your attention is front-loaded onto the one
decision that steers everything, not spread thin babysitting each step.

## What it kills

- **Untrustworthy "ready" queues.** `things ready` derives pickability from
  blockers and open committed sub-work. If it shows up, you can start it.
- **Plans only their author can run.** A plan clears plan review only if a cold
  agent could execute every task from the repo and the graph alone. That's the
  proof the front-loaded thinking landed in the store, not in the conversation
  you're about to throw away.
- **Checkbox "done."** A goal isn't a checkbox — it's an outcome fused to a
  verification, and closing a plan requires that verification walked against the
  real artifact. `reviewable` is a plan-level gate: every goal confirmed, grading
  the outcome, not the steps.
- **Verification that outlives its target.** An achieved stamp is bound to the
  goal text it blessed. Re-declare that goal and the stamp is void, so the plan
  can't close on a verification of an outcome nobody re-approved. Checkboxes stay
  ticked when the target moves; these don't.
- **Context lost between sessions.** A new session rebinds from a branch and an
  id: `things show <id>` hands it the task plus everything that inherits down to
  it. No handoff essay, no re-reading the last session's chat.
- **Discoveries filed into the void.** Hit a bug mid-task? One call captures it as
  work, linked to what you were doing — not a stray line in a chat log nobody reads
  again.

## The model, in one line

Two nouns. **Work** is one of three authored types — a **note** (a
noticing, no goals), a **task** (a committed step, carrying no goals), or a **plan**
(work with its own goals). **Comments** carry context or a stated decision and
inherit down to descendants. Status (`open → done | canceled`) and edges
apply to any type; where the work actually stands is *derived* — a `frontier` of
`ready`/`blocked`/`reviewable` computed from goals, blockers, and open committed
sub-work.

That's the surface. The full model — goals as outcome+verification, how plans
nest and who approves them, the cycle stage by stage — lives in `docs/WORKFLOW.md`,
and agents load it plus the per-activity procedure by running `things prime` and
`things prime <topic>`.

## Installing (early testing)

This is the current setup for people trying `things` while it's still in flux.

Prebuilt archives for macOS and Linux on amd64 and arm64 are on
[GitHub Releases](https://github.com/michaeldwan/things/releases). Each holds a
single `things` binary with the harness assets already baked in, so it needs no
checkout and no toolchain:

```console
$ tar -xzf things_<version>_macos_arm64.tar.gz
$ mv things ~/bin/          # anywhere on your PATH
$ things setup all          # installs the agent integrations
```

If you extracted the archive by double-clicking it in Finder rather than with
`tar`, macOS marks the binary as quarantined; clear it with
`xattr -d com.apple.quarantine things`.

To build from source instead, the rest of this section covers it.

Prerequisites: [mise](https://mise.jdx.dev) installed and activated.

```console
# Clone, install tool dependencies, build and install `things`, and wire it
# into your agent harnesses.
$ git clone https://github.com/michaeldwan/things && cd things
$ mise install           # installs Go, Node.js, pnpm
$ mise run dogfood       # builds `things` into ~/bin, installs plugin integrations
```

`mise run dogfood` builds `things` into `~/bin`, then runs `things setup all`
to install the Claude Code and pi integrations globally. If `things serve` runs
as a `dev.things.serve` LaunchAgent, the build restarts it onto the new binary.
Package dependencies install invisibly through `mise deps` when tasks run.
Integrations whose CLI is missing are skipped so one absent harness doesn't block
the others.

If you only want the binary without agent integrations, run `mise run binstall`.

There's nothing to configure per project. In any git repo, `things` uses the
origin remote as the project boundary automatically — `list`, `ready`, and `tree`
scope to it without a flag. For a non-repo directory, drop a `.things.toml` with
`project = "<name>"` at the root. `docs/ARCHITECTURE.md` covers boundary
resolution and storage in full; run `things prime` anytime to see what resolved.

Then point your agent at a fresh project and say "let's plan it."

## Execution config

Execution policy is optional, per install, and separate from `.things.toml`.
An installed release resolves storage in this order: `$THINGS_DIR`, `--db`,
`$THINGS_DB`, then `$XDG_CONFIG_HOME/things` or `~/.config/things`. `$THINGS_DIR`
cannot be combined with either exact-DB override; when `--db` and `$THINGS_DB`
are both set, `--db` wins. Release builds ignore `$THINGS_ISOLATED_DIR`.
`config.json` lives in the selected directory, or beside the exact database.

A source build does the opposite: it requires `$THINGS_ISOLATED_DIR`, uses
`$THINGS_ISOLATED_DIR/config.json`, and ignores `$THINGS_DIR`, `$THINGS_DB`,
`--db`, and the default. `things` doesn't ship a file. A missing file, `{}`, or
`null` means no execution overrides; an empty or whitespace-only file is invalid.

```json
{
  "models": {
    "small": "provider/small-model",
    "standard": "provider/standard-model",
    "large": "provider/large-model"
  },
  "hooks": {
    "after_task": "Run the project's per-unit review",
    "after_run": "Review the combined final diff"
  },
  "harness": {
    "pi": {
      "models": {"standard": "provider/pi-standard"},
      "hooks": {"after_task": "Run the pi review workflow"}
    }
  }
}
```

Harness overrides merge one key at a time. In the example, pi overrides only
`models.standard` and `hooks.after_task`; every sibling falls through to the
global value. An absent model tier, or an explicit empty string that suppresses
a global model, leaves the spawned agent on the executor's session model. An
absent or explicitly empty hook means nothing runs at that checkpoint -- the
procedure simply has no such step; validation still runs. Supported override
keys are `claude-code` and `pi`; unknown config fields and harness names are rejected.

## Serving agents over MCP

`things serve` runs the dashboard server in the foreground without opening a
browser, for a process supervisor to keep running. Besides the dashboard it
serves MCP at `http://127.0.0.1:7717/<owner>/<project>/mcp` (`THINGS_WEB_PORT`
changes the port), one endpoint per project named in `config.json`, beside the
execution keys above:

```json
{
  "owner": "md",
  "projects": {
    "things": ["git:github.com/michaeldwan/things", "project:agent-tasks"]
  }
}
```

`owner` defaults to `$USER`. Each project maps a name to the scope ids its
things carry: `git:<remote>` for a repo, `project:<name>` for a `.things.toml`
name. An agent connected to a project's URL works within those scopes and never
names a project. A URL naming an unconfigured project is refused with the
configured ones listed.

Point a harness at the URL. For Claude Code, a `.mcp.json` at the repo root:

```json
{
  "mcpServers": {
    "things": {"type": "http", "url": "http://127.0.0.1:7717/md/things/mcp"}
  }
}
```

The server speaks MCP 2026-07-28, and 2025-11-25 for clients that don't speak
2026-07-28 yet. It gives the agent the operating reference in its instructions,
one tool per agent command, a `prime` tool for procedure topics, and `execute`,
`planning` and `triage` as prompts (in Claude Code, `/mcp__things__execute
<ids>`, several ids separated by commas; pi starts them as skills, below). Writes are recorded under the
client's name and version, and a claim is held by the token `claim` returns.
Repos without an MCP config keep the plugin and CLI. This one runs its Claude
Code agents on MCP only: its `.claude/settings.json` also turns the plugin off
and denies the installed CLI.

### Moving a pi project to MCP

pi projects move one at a time; a project without a things entry in its
`.pi/mcp.json` keeps the CLI prime and CLI-backed skills. For each project:

1. Map it in `~/.config/things/config.json` under `owner` and `projects`, as
   above, and keep `things serve` running.
2. Add `.pi/mcp.json` at the project root, naming the server `things` (the
   skills call `mcp__things__prime`, so the name must be `things`):

   ```json
   {
     "mcpServers": {
       "things": {"url": "http://127.0.0.1:7717/<owner>/<project>/mcp"}
     }
   }
   ```

3. Trust the project in pi. pi reads a project's `.pi/mcp.json` only in a
   trusted project.
4. After `mise run binstall`, re-run `things setup pi` so the extension has the
   MCP-backed skills.

In that project the things extension injects no `things prime`, the server's
instructions and all 14 tools reach the model through pi's default codemode,
and the procedures start from the same skills: `/skill:things-execute <ids>`,
`/skill:things-planning`, `/skill:things-triage`. pi doesn't support MCP
prompts. Keep pi's default exposure: with `"exposure": "direct"` the server's
instructions never reach the model. A scripted `pi -p` run needs
`< /dev/null`, or it waits on stdin.

## Updating

Because the skills are thin pointers to `things prime <topic>`, the procedure they
reference updates as soon as the binary changes. After pulling:

```console
$ git pull
$ mise run dogfood
```

## Going deeper

| Doc | What it is | Who reads it |
|---|---|---|
| **README.md** | This — the canonical overview | Start here |
| **docs/WORKFLOW.md** | How you work with it — the cycle and the model | Anyone adopting or driving it |
| **docs/ARCHITECTURE.md** | How the tool is built — storage, project boundaries, internals | Contributors and the curious |
