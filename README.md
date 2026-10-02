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

To run an entire plan end-to-end without babysitting it, the `execute`
procedure (`/things:execute` in Claude Code, `/things-execute` in pi)
drives the loop autonomously inside an isolated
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
and agents get it plus the per-activity procedure from the MCP server: its
instructions, and its `prime` tool for each topic.

## Installing (early testing)

This is the current setup for people trying `things` while it's still in flux.
`things` runs as a local server, `things serve`, that agents reach over MCP.

Prerequisites: [mise](https://mise.jdx.dev) installed and activated, and
`claude` and `pi` on your PATH.

```console
$ git clone https://github.com/michaeldwan/things && cd things
$ mise install           # installs Go, Node.js, pnpm
$ mise run dogfood       # installs `things` into ~/bin, plus both agent plugins
```

`mise run dogfood` is `mise run binstall` followed by the Claude Code plugin
and pi extension installs in [Agent plugins](#agent-plugins). It runs both,
so with only one agent installed, run `mise run binstall` and that agent's
install by hand.

`mise run binstall` runs only on `main`. It bundles the CLI into
`~/.local/share/things/cli` and writes a `~/bin/things` launcher that runs it
with mise's `node` by absolute path, so run it again after a node major
upgrade. A Go `things` binary already at `~/bin/things` moves to
`~/bin/things-go`. If `things serve` runs as a `dev.things.serve` LaunchAgent,
binstall restarts it onto the new install. Package dependencies install
invisibly through `mise deps` when tasks run.

The [GitHub Releases](https://github.com/michaeldwan/things/releases) archives
still hold the Go CLI, which keeps every project in one `things.db` and serves
MCP on port 7717. To move a Go store to the server here, see
[Moving from the Go store](#moving-from-the-go-store).

The store is `$THINGS_DIR`, else `~/.config/things`: `config.json`,
`projects/<project>.db`, `backups/<project>/` and `server.lock`. Every command
takes `--dir` to name another one; run from a source checkout, the CLI has no
default store and requires it.

### Keeping the server running

Agents reach `things serve` on port 7720, so something has to keep it running.
On macOS, a LaunchAgent named `dev.things.serve` starts it at login and
restarts it if it exits, and binstall restarts it onto each new install.
Create it once:

```sh
mkdir -p ~/Library/LaunchAgents ~/Library/Logs
cat > ~/Library/LaunchAgents/dev.things.serve.plist <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>dev.things.serve</string>
  <key>ProgramArguments</key>
  <array>
    <string>$HOME/bin/things</string>
    <string>serve</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>$HOME/Library/Logs/things-serve.log</string>
  <key>StandardErrorPath</key>
  <string>$HOME/Library/Logs/things-serve.log</string>
</dict>
</plist>
EOF
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/dev.things.serve.plist
```

`http://127.0.0.1:7720/` then lists the store's projects, and
`~/Library/Logs/things-serve.log` says where it's serving. The store directory
is created on first start. To serve a store other than `~/.config/things`, add
an `EnvironmentVariables` dict setting `THINGS_DIR` to the plist. After editing
the plist, run `launchctl bootout gui/$(id -u)/dev.things.serve` and the
`bootstrap` line again.

Each repo that uses `things` names its project in `THINGS_PROJECT`, in the
environment its agent starts in. With mise active in your shell, the repo's
`mise.toml` does it:

```toml
[env]
THINGS_PROJECT = "my-project"
```

A Claude Code-only repo can set it in `.claude/settings.json` `env` instead. A
name is one or more `/`-separated segments of letters, digits, `.`, `_` and
`-`, such as `things` or `michaeldwan/things`. Several repos can share a
project. The project's database is created by its first write, so there's
nothing else to set up, and the repo carries no MCP config: the agent plugins
add the server.

Then install the plugin for your agent, below, start the agent in the repo, and
say "let's plan it."

### Agent plugins

Each plugin adds the `things` MCP server at `THINGS_MCP_URL`, default
`http://127.0.0.1:7720/mcp`, and sends `THINGS_PROJECT` to it as the
`X-Things-Project` header. The server gives the agent the `things` tools and
the procedures. The plugins also add commands that start a procedure: plan,
execute, triage.

**Claude Code** — the repo is a plugin marketplace named `things`. Add it from
GitHub or from a checkout. Claude Code runs the plugin from a copy it caches
per commit, so a checkout's new commits reach the next session after
`claude plugin marketplace update things` and
`claude plugin update things@things` (`mise run dogfood` runs both):

```console
$ claude plugin marketplace add michaeldwan/things      # or /path/to/checkout
$ claude plugin install things@things
```

That gives the `things` server, whose tools are named
`mcp__plugin_things_things__<tool>`, and `/things:plan`,
`/things:execute <id> [<id>...]` and `/things:triage`. In a repo without
`THINGS_PROJECT` the server offers only `prime`, which says how to opt in. A private repo needs git access that doesn't prompt: an SSH key
in `ssh-agent`, or `gh auth login` then `gh auth setup-git`. A GitHub install
updates with `claude plugin marketplace update things`, or turn on auto-update
for the marketplace under **Marketplaces** in `/plugin`. The plugin is on in
every repo once installed; turn it off in one with
`"enabledPlugins": {"things@things": false}` in its `.claude/settings.json`.

**pi** — install the package from a checkout. pi loads a local path in place,
so an edit reaches the next session or `/reload`:

```console
$ pi install /path/to/checkout/harness/pi
```

In a session started with `THINGS_PROJECT` set it adds the `things` server,
whose tools are named `mcp__things__<tool>`, `/things-plan`,
`/things-execute <id> [<id>...]` and `/things-triage`, and the matching skills;
without it, it adds nothing.

To try a branch's plugin for one session, from its worktree, run
`claude --plugin-dir harness/claude-code`, which replaces the installed
`things` plugin for that session, or `pi -e ./harness/pi`. pi loads the
worktree's copy beside the installed one; the `-e` copy loads first, and the
installed one then adds nothing. Set `THINGS_MCP_URL` to
point the session at a dev server; without it, it uses the one on 7720.
`mise run dogfood` is binstall plus both installs from the checkout.

## Execution config

Execution policy is optional, per install, and lives in the store's
`config.json`. `things` doesn't ship a file; a missing file means no execution
overrides.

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
keys are `claude-code` and `pi`; `executing` and `implementing` refuse to
render with any other, or with a model id that spans lines. Keys the file
doesn't use are ignored.

## Serving agents over MCP

`things serve` runs the server in the foreground for a process supervisor to
keep running, such as a `dev.things.serve` LaunchAgent whose plist runs
`~/bin/things serve`. It listens on `127.0.0.1:7720` (`THINGS_WEB_PORT` changes
the port). MCP is at `/mcp`, for the project the request's
`X-Things-Project` header names; a request with no header gets only the
`prime` tool, which says to set `THINGS_PROJECT`, and a header that isn't a
project name is refused. A project's dashboard is at `/<project>/`, a thing at
`/<project>/-/<id>`, and `/` lists the projects. A project is its database,
`projects/<project>.db`, with each `/` in the name written as `+`. Its first
write creates it, and says so; connecting or reading creates nothing, and a
project with no database reads as empty. Dashboard writes are recorded as
`config.json`'s `owner`, else `$USER`. One server serves a store: a second
`things serve` on it, or anything else holding the port, exits non-zero. While it runs, it backs up each project every 2 hours into
`backups/<project>/`; `things backup create|list|prune [project]` does the same
by hand.

The plugins configure the server for Claude Code and pi. Any other MCP client
needs the URL and the header, as in this `mcpServers` entry:

```json
{
  "mcpServers": {
    "things": {
      "type": "http",
      "url": "http://127.0.0.1:7720/mcp",
      "headers": {"X-Things-Project": "my-project"}
    }
  }
}
```

The server speaks MCP 2026-07-28, and 2025-11-25 for clients that don't speak
2026-07-28 yet. It gives the agent the operating reference in its instructions,
one tool per operation, a `prime` tool for procedure topics, and `execute`,
`planning` and `triage` as prompts (in Claude Code,
`/mcp__plugin_things_things__execute <ids>`, several ids separated by
commas). The Claude Code plugin's
`/things:execute` and the pi extension's `/things-execute` start the same
procedures.
Writes are recorded under the client's name and version, and a claim is held
by the token `claim` returns.

### pi

With `THINGS_PROJECT` set, the things extension (from `mise run dogfood`)
registers the `things` server and adds the `/things-plan`,
`/things-execute <ids>` and `/things-triage` commands and the matching skills,
and the server's instructions and tools reach the model through pi's default
codemode. A `things` server in the project's `.pi/mcp.json` takes precedence
over the extension's, so delete one an earlier setup wrote. pi doesn't support
MCP prompts. Keep pi's default exposure: with `"exposure": "direct"` the server's
instructions never reach the model. A scripted `pi -p` run needs
`< /dev/null`, or it waits on stdin.

## Moving from the Go store

For a machine whose data is in a Go store: `things.db` in `$THINGS_DIR`, else
`~/.config/things`. The server here keeps a database per project, so each
project in the Go `config.json` `projects` map, a name and the scopes its
things carry, becomes one. Run these from the repo's `main` checkout; the
paths below assume the default store.

1. **Install.** Pause agent sessions, then `mise run dogfood`. It moves the Go
   `~/bin/things` to `~/bin/things-go`, installs the new CLI as
   `~/bin/things`, and restarts the `dev.things.serve` LaunchAgent, whose plist
   runs `~/bin/things serve`: from here the new server serves port 7720 and the
   Go server is gone, so nothing writes the Go store. If no LaunchAgent ran the
   Go server, stop however you ran it (`things web` or `things serve`), then
   set one up as in [Keeping the server running](#keeping-the-server-running).
2. **Take the final Go backup.** Every import reads it, never the live
   `things.db`:

   ```console
   $ ~/bin/things-go backup create      # prints the backup's path: <backup>
   ```

3. **List the projects and their scopes:**

   ```console
   $ jq -r '.projects | to_entries[] | "\(.key): \(.value | join(" "))"' ~/.config/things/config.json
   ```

   For scopes no project names yet, `~/bin/things-go scope list` shows every
   scope the store's things carry. A Go store that never served MCP has no
   `projects` map, and this prints nothing. Pick a project name for each
   group of scopes from `scope list` yourself.
4. **Import each project:**

   ```console
   $ things import --scope <scope> [--scope <scope> ...] <project> <backup>
   ```

   It prints the project's counts, then a line for each thing skipped, edge
   dropped and old id left as written in prose. Rerunning adds only what's new.
5. **Compare.** With the repo's `go-reference` tag fetched:

   ```console
   $ mise run import:compare -- --snapshot <backup> --imported ~/.config/things --config ~/.config/things/config.json
   ```

   It runs the Go server on a copy of the backup and the new server on a copy
   of the store, and compares each project's things, statuses and frontier.
   Zero differences is the pass; otherwise it exits non-zero. Without a
   `projects` map, compare one project at a time, naming the scopes you
   imported it with:

   ```console
   $ mise run import:compare -- --snapshot <backup> --imported ~/.config/things --project <project> --scope <scope> [--scope <scope> ...]
   ```
6. **Take the first backups:** `things backup create` (every project).
7. **Point each repo at its project.** In each repo, set `THINGS_PROJECT` to
   its project's name and remove the MCP config that named the Go server, as
   in [Moving a repo to `THINGS_PROJECT`](#moving-a-repo-to-things_project).
8. **Check.** `http://127.0.0.1:7720/` lists every project, and
   `things backup list` shows a backup for each. In each repo, a new agent
   session has the `things` tools, and `ready` lists the work you expect.

**What stays behind.** An import takes the live things carrying one of the
project's scopes, and the unscoped things under them through `child_of`. Left
in the Go store: things whose scopes no project names, unscoped things with no
scoped `child_of` ancestor, and deleted things. `~/bin/things-go scope list`
counts them (`scope: null` for unscoped).

**Rollback.** The Go store isn't written after step 1, so it is as the final
backup left it; writes made through the new server are lost.

```console
$ mv ~/bin/things ~/bin/things-ts
$ mv ~/bin/things-go ~/bin/things
$ launchctl kickstart -k gui/$(id -u)/dev.things.serve
```

Then restore the MCP config each repo had before step 7 and re-add any
local-scope entries you removed.

## Updating

The server reads its instructions and procedures from the installed copy when
it starts, so a restart picks up a new install. After pulling, on `main`:

```console
$ git pull
$ mise run dogfood
```

binstall restarts the `dev.things.serve` LaunchAgent; restart `things serve`
yourself under any other supervisor.

### Moving a repo to `THINGS_PROJECT`

The server used to serve each project's MCP at `/<owner>/<project>/mcp`, and
`things init` wrote that URL into a repo's `.mcp.json` and `.pi/mcp.json`. The
server no longer serves those URLs. In each repo still configured that way:

1. Set `THINGS_PROJECT` to the project's current name, the `<project>` in the
   old URL, for example in the repo's `mise.toml` `[env]`.
2. Remove the `things` server from `.mcp.json` and `.pi/mcp.json`, deleting a
   file that holds nothing else. Remove any local-scope Claude Code entry for
   the old URL too: `claude mcp list` shows it, and
   `claude mcp remove -s local <name>` removes it.
3. If the repo's `.claude/settings.json` has `"things@things": false` under
   `enabledPlugins`, remove it. That setting turns the plugin off in the repo,
   and an earlier move to MCP added it.
4. Start a new session from a shell with `THINGS_PROJECT` set. `ready` lists
   the project's work.

## Going deeper

| Doc | What it is | Who reads it |
|---|---|---|
| **README.md** | This — the canonical overview | Start here |
| **docs/WORKFLOW.md** | How you work with it — the cycle and the model | Anyone adopting or driving it |
| **docs/ARCHITECTURE.md** | How the tool is built — storage, project boundaries, internals | Contributors and the curious |
