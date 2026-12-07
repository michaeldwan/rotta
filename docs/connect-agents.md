# Connect agents

rotta connects [Claude Code](https://github.com/anthropics/claude-code),
[Codex](https://github.com/openai/codex), [pi](https://pi.dev) and
[Antigravity](https://antigravity.google) through
the `rotta` CLI. Run `rotta setup` once on a machine. It saves your server's
URL, signs you in, and installs each agent's integration. After that, every
session in any directory has rotta's tools and the planning, executing and
triage commands.

Each integration starts the CLI's relay, `rotta mcp`, in the session's
directory. The relay works out the server and project for that directory on
every call, and sends the call to the server with your stored sign-in. A
change to the config file, your sign-in or a repo's git config applies to
the next call, with no restart. Any other agent that can start a stdio MCP
server can use the relay too; see [Other agents](#other-agents).

None of this needs a clone of this repo.

## Install the CLI

The CLI is one binary, built for macOS and Linux on arm64 and x64:
`darwin-arm64`, `darwin-x64`, `linux-x64` and `linux-arm64`. It doesn't need
Node. There's no build for Windows, or for Linux with musl, such as Alpine.
Install it in any of these ways.

**The install script:**

```sh
curl -fsSL https://raw.githubusercontent.com/michaeldwan/rotta/main/install.sh | sh
```

It downloads this machine's binary from the latest GitHub release and checks
it against the release's `SHA256SUMS`, refusing one that doesn't match. It
installs the binary at the [path agents run it from](#where-agents-run-it-from)
and links `~/.local/bin/rotta` to it. When `~/.local/bin` isn't on your
`PATH`, it says so and prints the line to add to your shell's profile. It
doesn't run setup.

If your shell then says `command not found: rotta`, `~/.local/bin` isn't on
your `PATH`. Add it to your shell's profile and to the current shell. For
zsh:

```sh
echo 'export PATH="$HOME/.local/bin:$PATH"' >> ~/.zshrc
export PATH="$HOME/.local/bin:$PATH"
```

Two variables change what the script downloads:

- `ROTTA_VERSION` installs that release, such as `2026.12.3`, instead of the
  latest:

  ```sh
  curl -fsSL https://raw.githubusercontent.com/michaeldwan/rotta/main/install.sh | ROTTA_VERSION=<version> sh
  ```

- `ROTTA_RELEASES_URL` downloads from a mirror instead of
  `https://github.com/michaeldwan/rotta/releases`. The mirror must serve
  files at the same paths GitHub does: `latest/download/<file>` and
  `download/v<version>/<file>`.

**npm or pnpm:**

```sh
npm install -g rotta
pnpm add -g rotta
```

The CLI doesn't run on Node, even when npm or pnpm installs it. The `rotta`
package's command is a shell script. It runs the binary from the platform
package that npm or pnpm installs with it as an optional dependency,
`@michaeldwan/rotta-<os>-<cpu>`. An install that leaves out optional
dependencies, such as with `--omit=optional`, has no binary to run.

**mise:**

```sh
mise use -g github:michaeldwan/rotta
```

mise downloads the binary for your machine from the latest GitHub release.

**A download:** get `rotta-<os>-<cpu>` for your machine from the
[latest release](https://github.com/michaeldwan/rotta/releases/latest). The
release's `SHA256SUMS` lists each binary's SHA-256 checksum. Make it
executable and run setup with it:

```sh
chmod +x rotta-darwin-arm64
./rotta-darwin-arm64 setup --url https://rotta.example.com
```

The macOS binaries are signed ad hoc, not notarized by Apple, so Gatekeeper
can refuse to run one that a browser downloaded. Remove the browser's
quarantine mark with `xattr -d com.apple.quarantine rotta-darwin-arm64`, or
download with `curl`, which doesn't add one.

### Where agents run it from

Agents start MCP servers with a minimal `PATH`, which may not reach the
`rotta` on yours. So `rotta setup` copies the binary it runs from to
`~/.local/share/rotta/bin/rotta`, or `$XDG_DATA_HOME/rotta/bin/rotta` when
`XDG_DATA_HOME` is set, and records that path. Every integration runs that
copy. The install script installs to the same path. So upgrading or
uninstalling the copy that npm, pnpm or mise installed leaves your agents
working.

## Run setup

```sh
rotta setup --url https://rotta.example.com
```

Setup:

1. Saves the URL as `url` in the [config file](#the-config-file). A URL with
   no path gets `/mcp`, so the line above saves
   `https://rotta.example.com/mcp`.
2. Signs you in through Cloudflare Access in your browser, unless a stored
   sign-in still works or the server is on loopback. Sign in with an email
   your Access policy allows.
3. Copies the binary it runs from to the
   [path agents run it from](#where-agents-run-it-from), unless it's already
   running from there or the copy there is the same.
4. Sets up each agent it finds on your `PATH`:
   - **Claude Code:** installs the `rotta@rotta` plugin from the `rotta`
     marketplace on GitHub (`michaeldwan/rotta`). The plugin's MCP server
     starts the relay, and it adds the `/rotta:*` commands.
   - **Codex:** registers the relay with `codex mcp add rotta`, replacing any
     older `rotta` server entry, and installs the `rotta@rotta` plugin from
     the same marketplace for the `$rotta:*` skills.
   - **pi:** installs the extension with
     `pi install npm:@michaeldwan/pi-rotta`. It registers the relay and adds
     the `/rotta-*` commands and skills.
   - **Antigravity:** registers the relay with `agy mcp add rotta` in
     `~/.gemini/config/mcp_config.json`, replacing any older `rotta` entry,
     and installs the `rotta` plugin from GitHub (`harness/antigravity`) for
     the `/rotta-*` skills.
5. Checks that each agent's rotta integration is on the CLI's version
   ([Integration versions](#integration-versions)).
6. Records the copied binary's path as `relay` in the config file and in a
   `relay` file beside it, unless an integration's version differs. Run from
   a rotta checkout, it records Node and the checkout's script instead
   ([The relay record](#the-relay-record)).

It prints a short report: the server and sign-in, a line for each agent
saying what setup did, and what to do next. A failed step shows what went
wrong, and the fix when it's known, in place of the ✓:

```text
Connected to https://rotta.example.com, signed in just now

✓ Claude Code  installed rotta@rotta
✓ Codex        registered the relay, installed rotta@rotta
– pi           not installed

Next: restart Claude Code and start a new Codex thread. Then, in a repo, run /rotta:plan in Claude Code or $rotta:plan in Codex.
```

With `--json` it prints the report as JSON ([Text or JSON](#text-or-json)):

- `config`: the config file.
- `url`: the server URL, whether setup `changed` the config file's, and a
  `note` when the URL comes from `ROTTA_MCP_URL`.
- `sign_in`: its `status`, `not_needed`, `signed_in`, `new` or `failed`,
  with a failure's `reason` and `fix`.
- `relay`: the `command` and `args` setup records, whether they or the
  copied binary `changed`, and `copied_from`, the binary it copied. With
  `not_recorded`, setup kept the record it found instead, and says why:
  `command` and `args` are then the ones it would have recorded, and
  config.json still holds the record that agents run.
- `source`: where the integrations came from, `published` or a `checkout`.
- `harnesses`: for each agent, whether it was found (`detected`), what each
  of its `steps` did, and its integration's installed and `expected`
  `version`. A step has a `status` (`changed`, `unchanged`, `manual`,
  `skipped` or `failed`), a `detail`, a short `summary`, and for a failure
  the `fix` when it's known.
- `ok`: whether the sign-in and every step worked.

It exits 1 when the sign-in or a step failed, or when an agent you named
isn't installed.

### Integration versions

Each integration reads the relay record, and one from another release may
not read the record this CLI writes. So after setting up the agents, setup
reads the version of each one's integration: the `rotta@rotta` plugin that
`claude plugin list` and `codex plugin list` report, the `rotta` plugin that
`agy plugin list` reports, and the `@michaeldwan/pi-rotta` that pi loads. When one differs from the CLI's
release, setup leaves the record it found as it was and says so in the
report's `relay.not_recorded`. That agent's `version` step fails with both
versions and the fix, and setup exits 1. Fix it, then run `rotta setup`
again.

pi installs its packages with npm or the `npmCommand` in its settings, in
`~/.pi/agent/npm`. pnpm holds back a version published less than a day ago,
and `pi update` succeeds without moving past it. To take the release now, run
`pnpm update @michaeldwan/pi-rotta --config.minimum-release-age=0` in
`~/.pi/agent/npm`, or run `rotta setup` again a day after the release.

With no record yet, setup writes one, since no integration reads an older
one. A CLI that isn't a release build, run from a checkout's source, and
setup with `--from`, which loads the checkout's integrations, report the
installed versions without comparing them.

Then start a new session: restart Claude Code, start a new Codex or
Antigravity session, or start a new pi session or run `/reload`.

Running setup again changes only what's out of date. Without `--url` it uses
the URL [`rotta identify`](#see-what-a-session-uses) finds in the current
directory, usually the config file's.

To connect to a
[local run of your deployment repo](cloudflare.md#check-your-deployment-repo-before-deploying),
run `rotta setup --url http://127.0.0.1:8787`. A loopback server needs no
sign-in.

### Setup options

```sh
rotta setup [--url <url>] [--from <checkout>] [--skills-dir <dir>] [<harness>...]
```

- **`<harness>...`:** set up only these: `claude-code`, `codex`, `pi`,
  `antigravity`, or `generic` for [any other agent](#other-agents). Default:
  every one installed, except `generic`.
- **`--url <url>`:** the server URL to save.
- **`--from <checkout>`:** install the integrations from a rotta checkout
  instead of the published ones, such as to try a branch in a scratch home.
  Claude Code and pi load the checkout in place. Codex and Antigravity copy
  the plugin, so run setup again after changing it.
- **`--skills-dir <dir>`:** for `generic`, where to install the skills.

[`rotta uninstall`](#uninstall) takes rotta out again.

## Text or JSON

Every command prints readable text for a person. It prints JSON instead
with `--json`, or when Claude Code, Codex, pi or Antigravity runs it. The CLI looks for
one of them among its parent processes, as
[`rotta identify`](#see-what-a-session-uses) does. When it finds none
there, as in Codex's sandbox, which can't read the process table, it goes by
the agent whose session variables are set, if only one's are. `--no-json`
prints text even under an agent.
Whether the output goes to a terminal doesn't matter, since an agent may run
commands in one. Scripts and agent procedures that read a command's output
pass `--json`. `rotta identify` always prints JSON.

`rotta --help` lists the commands people run. `rotta identify` and
`rotta mcp`, which agents and harnesses run, are left out of it but work
the same, with help of their own (`rotta identify --help`).

## Sign in

Setup signs you in to the server it saves. To sign in again, or to another
server, such as one a [`paths` rule](#the-config-file) names:

```sh
rotta login https://rotta-team.example.com
```

Without a URL, `rotta login` signs in to the server `rotta identify` resolves
in the current directory. Only the URL's origin matters. The sign-in is
stored by origin in `credentials.json` beside the config file, readable only
by you, with a refresh token the relay uses to keep it current. One sign-in
serves every session in every agent.

`rotta logout [<url>]` forgets a server's stored sign-in.

With `--json`, `rotta login` prints one line: `server`, `signed_in`, and
either the `file` it saved the sign-in in, `expires_at` and `refreshable`,
or the `reason` no sign-in was needed. `rotta logout` prints `server` and
`removed`, whether there was a sign-in to forget.

## Choose a project

Each call runs in one project. The relay uses the first of these that names
one:

1. The call's `project` argument.
2. `ROTTA_PROJECT` in the relay's environment.
3. The most specific [`paths` rule](#the-config-file) with a `project` for
   the session's directory.
4. The repo's `rotta.project` git config.
5. The repository name in the `origin` remote's URL: its last path segment
   without `.git`, so both `git@github.com:acme/web.git` and
   `https://github.com/acme/web` give `web`.

Common setups:

- **A directory tree, such as every repo under `~/src/acme`:**

  ```sh
  rotta config set project acme --path ~/src/acme
  ```

  Without `--path`, the rule is for the current directory. This also gives a
  plain directory or a repo with no remote a project.

- **One repo and its worktrees:** `git config rotta.project acme`. Git config
  lives in `.git/config`, so worktrees of a clone share it and a separate
  clone needs its own.
- **One session:** `ROTTA_PROJECT=acme claude`. Codex starts the relay
  without your shell's environment, so `ROTTA_PROJECT` doesn't reach it there;
  use a `paths` rule or git config instead.
- **One call:** every tool but `prime` and `projects` takes a `project`
  argument, so an agent can work in another project without changing
  anything. A session whose directory has no project still has every tool,
  and its agent passes `project` on each call.

**Projects are created on request.** A call naming a project the server
doesn't have is refused with the projects it does have, and connecting,
reading or writing never creates one. An agent creates a project with
`create_project` when you ask it to, so a mistyped name can't start a new
project. The `projects` tool lists the server's projects.

**Naming rules.** Project names are `/`-separated segments of ASCII letters,
digits, `.`, `_` and `-`, such as `web` or `acme/web`. A segment can't be
empty or only `.`, `..`, `_` or `-`. Names match without regard to case and
keep the case they were created with.

## The config file

The config file is `$XDG_CONFIG_HOME/rotta/config.json`, or
`~/.config/rotta/config.json` when `XDG_CONFIG_HOME` isn't set. Setup
creates it. For example:

```json
{
  "url": "https://rotta.example.com/mcp",
  "hooks": { "after_run": "Run the code-review skill over the whole change" },
  "harness": {
    "codex": { "hooks": { "after_task": "Run the code-review skill on the task's diff" } }
  },
  "paths": {
    "~/src/acme": {
      "url": "https://rotta-acme.example.com/mcp",
      "project": "acme",
      "hooks": { "after_task": "" }
    }
  },
  "relay": { "command": "/Users/alice/.local/share/rotta/bin/rotta" }
}
```

- **`url`:** the server's MCP URL.
- **`paths`:** rules by directory, each an absolute path or one starting with
  `~/`. A rule applies to its directory and everything under it, compared by
  whole path segments, so `~/src/acme` doesn't match `~/src/acme-old`. A rule
  can set `url`, `project` and `hooks`. Where several rules apply, the most
  specific one that sets a key wins, for each key on its own.
- **`hooks`:** the [hooks](#hooks) for every session.
- **`harness.<name>.hooks`:** hooks for one agent: `claude-code`, `codex`,
  `pi`, `antigravity`, or the name an [other agent's](#other-agents) relay is registered
  with.
- **`relay`:** the command that starts the relay, written by setup. See
  [The relay record](#the-relay-record).

`ROTTA_MCP_URL` in the relay's environment beats every `url` in the file, and
`ROTTA_PROJECT` beats every `project`. `ROTTA_HOST` sets the machine name
writes record. Codex doesn't pass any of them to the relay.

A `paths` rule that sends a tree to another server needs a sign-in to that
server: run `rotta login <its url>` once.

### Edit it

`rotta config` changes one value and keeps the rest of the file, including
keys it doesn't know. It refuses a file that isn't a valid config rather than
overwrite it.

```sh
rotta config set url <url> [--path <dir>]
rotta config set project <name> [--path <dir>]
rotta config set hook <after_task|after_run> <prompt> [--harness <name> | --path <dir>]

rotta config unset url [--path <dir>]
rotta config unset project [--path <dir>]
rotta config unset hook <after_task|after_run> [--harness <name> | --path <dir>]
```

`--path` puts the value in that directory's `paths` rule. A `url` or hook
without `--path` is the file's top-level one. A URL with no path gets `/mcp`,
as with setup. A project is always set for a
directory, the current one without `--path`. Each command says what it
changed. With `--json`, it prints one line: `file`, `at` (where in the file,
such as `paths["~/src/acme"].project`), `value` and `changed`.

### Hooks

Hooks add steps to rotta's procedures:

- **`after_task`** runs after each task's checks pass, such as a review of
  the task's change.
- **`after_run`** runs once over the whole change at the end of an execute
  run, after the checks and goals are settled.

Each is a prompt for the agent. They're set on your machine because they
depend on its tools. The relay resolves them for the session's agent and
directory and sends them with each request, and the server writes them into
the `implementing` and `executing` procedures. A procedure leaves out a hook
that isn't set.

They merge one hook at a time, each level replacing only the hooks it sets:

1. the top-level `hooks`;
2. the agent's `harness.<name>.hooks`;
3. each matching `paths` rule's `hooks`, from the broadest directory to the
   most specific.

An empty prompt sets a hook to nothing, which turns off a hook a broader
level set. In the example above, a Codex session under `~/src/acme` gets the
top-level `after_run` and no `after_task`. These commands write those hooks:

```sh
rotta config set hook after_run "Run the code-review skill over the whole change"
rotta config set hook after_task "Run the code-review skill on the task's diff" --harness codex
rotta config set hook after_task "" --path ~/src/acme
```

### The relay record

`rotta setup` records the command every integration starts the relay with,
as `relay` in the config file. It has `command`, an absolute path, and
`args`, the arguments that come before `mcp`, when there are any. An
integration runs the command, then the arguments, then
`mcp --harness <name>`.

- Run from an installed CLI, setup records the
  [copied binary](#where-agents-run-it-from) alone:
  `{"command": "/Users/alice/.local/share/rotta/bin/rotta"}`.
- Run from a rotta checkout under Node, such as with `bin/rotta-dev setup`,
  setup copies nothing. It records that Node as the command, and the
  checkout's `packages/cli/src/main.ts` as the one argument. When the Node
  comes from mise or Homebrew, setup records it through the link that
  follows its upgrades, such as mise's `installs/node/24`.

Setup writes the same record to a `relay` file beside the config file, for
the Claude Code plugin's script, which can't read JSON: a `command=<path>`
line, then one `arg=<value>` line per argument, in order.

Neither the Claude Code plugin nor the pi extension runs a `relay` of another
form, such as the `{"node": ..., "cli": ...}` that older releases of setup
wrote. `rotta setup` replaces it, setting up every harness at once: the
older integrations read only that form, so naming some harnesses is refused
until then.

## See what a session uses

```sh
rotta identify [<directory>] [--harness <name>]
```

`rotta identify` prints, as JSON, what a session in a directory (default: the
current one) uses:

- `url` and `project`, each with its `source`, such as `config`, `paths`,
  `git config` or `origin`, and the rule or file it came from;
- `host`, the machine name writes record;
- `harness`, the agent it's running under, with its session and model where
  the agent sets them. `--harness <name>` names the agent instead of
  detecting it;
- `hooks`, each with the level that set it;
- `config`, the config file it read, and why it was ignored if it's invalid;
- `ready`, true when both a URL and a project were found.

A value it couldn't find has `missing`, what's missing, and `fix`, a command
that supplies it. It reads only the config file, git, the environment and the
process table, never the network, so it doesn't check the server or your
sign-in; [`rotta status`](#check-the-connection) does. Agents run it too: when a session's directory has no project, the
server's instructions tell the agent to pass the project you name, or the
`project.value` that `rotta identify` prints.

## Check the connection

```sh
rotta status [<directory>]
```

`rotta status` shows, on one screen, what a directory (default: the current
one) is connected to:

- the CLI's version;
- the server URL, whether the server answers, and its version;
- whether you're signed in, who the server takes you to be, and when the
  access token expires;
- the directory's project, and whether the server has it, by name or alias;
- the relay command setup recorded;
- each agent's rotta integration: whether it's installed and turned on, and
  whether its version matches the CLI's release. A dev build of the CLI
  doesn't compare them. An agent whose CLI doesn't answer within 30 seconds
  is reported as unknown.

A problem has its fix under it. Status asks the server two quick questions,
the `projects` tool and `/_/me`, and changes nothing: it doesn't renew an
expired sign-in, since a renewal has to be saved to `credentials.json`. The
relay renews it on its next call. With `--json` it prints each check as
`{status, detail, fix?}` with its own fields, where `status` is `ok`,
`problem`, `unknown` (couldn't be checked) or `none` (an agent that isn't
installed), and `ok` is false when any check found a problem.

To check from inside an agent, start a new session in a repo and ask the agent to call the rotta `prime`
tool with the `reference` topic, then to `list` the project's things. `prime`
answers whenever the server is reachable and you're signed in. `list` also
needs a project the server has.

## Fix problems

```sh
rotta doctor [<directory>] [--fix]
```

`rotta doctor` runs every check `rotta status` runs, and these:

- the server and the CLI are on the same release. A dev build on either
  side is shown but not compared;
- the config file is valid;
- `credentials.json` is readable only by you;
- the relay command setup recorded still exists and prints rotta's version,
  and the `relay` file holds the same command as `config.json`;
- no `.mcp.json` in the directory, or a directory above it, registers a
  `rotta` server other than the relay, or runs the relay with a
  `ROTTA_MCP_URL` that names another server;
- Codex's and Antigravity's registered rotta servers run the recorded relay.

Each problem says what's wrong and how to fix it. Doctor fixes some of them
itself, by running one step of `rotta setup` again: it copies the CLI into
place and records it as the relay, rewrites the `relay` file, registers the
relay with Codex or Antigravity, installs, turns on or updates an agent's integration
that's missing, turned off or behind the CLI, or makes `credentials.json`
private. It leaves the relay record of an earlier rotta to `rotta setup`,
which replaces it once every integration is on this release. It changes nothing
else. You fix the rest by hand, such as signing in with `rotta login`, or
removing a `rotta` server from a repository's `.mcp.json`, which belongs to
the repository.

At a terminal, doctor asks before each fix. `--fix` makes every fix it can
without asking. Under an agent, or with `--json`, it only reports, unless
you pass `--fix`. After fixing, it checks everything again and reports
where things stand. It exits 1 while a problem is left. With `--json` it
prints each check as `{name, title, group, status, detail, fix?, repair?}`,
where `repair` says what `--fix` does, and the fixes it tried as `fixes`.

## When a call fails

The relay always lists rotta's tools. When the server can't be reached, it
lists the ones built into the CLI, and once the server answers, tells the
agent to list the server's, which may differ when the versions do. So a
problem shows up as a tool call's
result: a JSON object with a `code`, a `message`, and usually a `fix`. Fix it
from a terminal and ask the agent to retry. The session doesn't need
restarting.

| `code`                | What happened                                                                                                              | Fix                                                                                                                                |
| --------------------- | -------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `no_server_url`       | No server URL for the session's directory: no `ROTTA_MCP_URL`, and no `url` in the config file or a matching `paths` rule. | `rotta config set url <url>`, or `rotta setup --url <url>`.                                                                        |
| `invalid_config` | The config file isn't valid JSON or has a value rotta can't use, so its URL, `paths` rules and hooks are all ignored. The message names the file and the problem. | Correct the file, or remove it and run `rotta config set url <url>` again. |
| `not_signed_in`       | No stored sign-in for the server, or it expired and couldn't be refreshed, or the server refused it (HTTP 401).            | `rotta login <server>` in a terminal.                                                                                              |
| `sign_in_unavailable` | Refreshing the sign-in couldn't reach the authorization server, or another relay held the credentials lock too long.                                                            | Check the network and retry. If it keeps failing, `rotta login <server>`.                                                          |
| `server_unreachable`  | The server didn't answer at the URL.                                                                                       | Check that the server is running and the URL is right. `rotta identify` says where the URL comes from.                             |
| `forbidden`           | The server refused the signed-in user (HTTP 403): the Access policy doesn't allow that email.                              | `rotta login <server>` as another user, or ask the server's owner to allow you.                                                    |
| `server_error`        | The server answered with another HTTP or JSON-RPC error. The message has its response.                                     | Depends on the response.                                                                                                           |
| `no_project`          | The call names no project and the session's directory has none.                                                            | Pass `project`, or set one for the directory: `rotta config set project <name> --path <dir>` or `git config rotta.project <name>`. |
| `unknown_project`     | The server has no project by that name. The result lists the projects it has.                                              | Use an existing project, or have the agent call `create_project` if you want a new one.                                            |
| `validation`          | An argument isn't valid, such as a `project` that can't be a project name.                                                 | Correct the argument.                                                                                                              |

Problems that keep the relay from starting show up in the agent instead:

- **Claude Code:** the plugin's script runs the command in the `relay` file.
  When that command is gone, or an argument that's an absolute path is (such
  as a checkout's `main.ts` that moved), it runs the `rotta` on Claude Code's
  `PATH` instead, if there is one, and notes that in the server's MCP log.
  When setup hasn't run, the file names no command, it holds an older
  release's record, or the command is gone and there's no `rotta` on `PATH`,
  the plugin's `rotta` server connects with no tools. Its instructions tell
  the agent what's wrong, to run `rotta setup`, and how to install the CLI.
  The same reason is in Claude Code's MCP log for the server
  (`mcp-logs-plugin-rotta-rotta`). Run `rotta setup`, then run `/mcp` to
  reconnect or restart Claude Code.
- **pi:** the extension runs the command in the config file's `relay`, or in
  the `relay` file when the config file isn't valid JSON. It has no fallback.
  When setup hasn't run, there's no record or an older release's, or the
  command or an argument that's an absolute path is gone, it adds no server.
  It warns once, at the start of the session, with what's wrong, to run
  `rotta setup`, and how to install the CLI. Run `rotta setup`, then
  `/reload`.
- **Codex:** setup registers the relay as Codex's `rotta` server, with
  `codex mcp add rotta [--env XDG_CONFIG_HOME=<dir>] -- <command> [<args>...] mcp --harness codex`.
  The `--env` is there when `XDG_CONFIG_HOME` is set. Codex runs the server
  as registered, with no fallback. `codex mcp list` shows its command. If
  that names a file that's gone, run `rotta setup`, then start a new thread.
- **Antigravity:** setup registers the relay in
  `~/.gemini/config/mcp_config.json`, with
  `agy mcp add [--env XDG_CONFIG_HOME=<dir>] rotta -- <command> [<args>...] mcp --harness antigravity`.
  `agy mcp list` shows its command. If that names a file that's gone, run
  `rotta setup`, then start a new session.

## Update

How you update the CLI depends on how you installed it:

- **The install script:** run it again. It replaces the binary agents run,
  so new sessions run the new one, with no setup. When agents still run a
  CLI an earlier setup recorded, such as one on Node, it says to run
  `rotta setup`.
- **npm, pnpm, mise or a download:** upgrade it the same way, such as with
  `npm install -g rotta@latest`, then run `rotta setup`. Setup copies the new
  binary over the one agents run. Until then, they keep running the old one.

Either way, the new binary goes to a temporary file that's renamed over the
old one, so sessions already running keep theirs.

`rotta setup` on its own also updates the integrations: the Claude Code,
Codex and Antigravity plugins and the pi extension. Start new sessions
afterwards.

## Uninstall

```sh
rotta uninstall [--skills-dir <dir>] [<harness>...]
```

With no agent named, `rotta uninstall` removes rotta from the machine. It
doesn't ask first.

1. It takes rotta out of each agent it finds on your `PATH`:
   - **Claude Code:** uninstalls the `rotta@rotta` plugin and removes the
     `rotta` marketplace.
   - **Codex:** removes the `rotta` server, the `rotta@rotta` plugin and the
     `rotta` marketplace.
   - **pi:** removes the `@michaeldwan/pi-rotta` extension.
   - **Antigravity:** removes the `rotta` server and uninstalls the `rotta`
     plugin.
2. It removes the files setup and the install script wrote:
   - the [config file](#the-config-file), with its hooks and `paths` rules;
   - the `relay` file beside it;
   - `credentials.json`, your sign-ins to every server;
   - the binary at the [path agents run it from](#where-agents-run-it-from);
   - `~/.local/bin/rotta`, when it's a link to that binary.

   It also removes the directories those leave empty.

If an agent's step fails, the files in step 2 stay and the command exits 1.
Fix the problem and run it again.

When the `rotta` you ran isn't the binary at that path, as with one that npm,
pnpm or mise installed or one you downloaded, uninstall leaves it. The report
gives its path and the command that removes it: `npm uninstall -g rotta`,
`pnpm remove -g rotta`, `mise unuse -g github:michaeldwan/rotta`, or `rm` with
its path.

Name agents to take rotta out of those only:

```sh
rotta uninstall codex
```

The config file, sign-ins and binary stay, and the other agents keep working.
It exits 1 when a named agent isn't installed.

`--skills-dir <dir>` removes the skills
[`rotta setup generic --skills-dir <dir>`](#other-agents) copied there. On
its own it removes only those skills, and everything else stays. With agents
named, it removes the skills as well. To remove both the skills and rotta
itself, remove the skills first, since `rotta uninstall` can remove the CLI.

Uninstall changes nothing on the server. Your projects stay there, and
[Delete a deployment](cloudflare.md#delete-a-deployment) covers removing the
server itself. Sessions already running keep the integration they loaded, so
restart them.

With `--json` it prints `scope` (`machine`, or `agents` when you named some or passed `--skills-dir`
alone),
`harnesses` with each agent's `remove` step, `removed` (each file's `what` and
`path`), `cli_left` (the `path` and `command` for a CLI it left), and `ok`.

## Commands

| Procedure | Claude Code              | Codex                    | pi                       | Antigravity              |
| --------- | ------------------------ | ------------------------ | ------------------------ | ------------------------ |
| Plan      | `/rotta:plan`            | `$rotta:plan`            | `/rotta-plan`            | `/rotta-plan`            |
| Execute   | `/rotta:execute <id>...` | `$rotta:execute <id>...` | `/rotta-execute <id>...` | `/rotta-execute <id>...` |
| Triage    | `/rotta:triage`          | `$rotta:triage`          | `/rotta-triage`          | `/rotta-triage`          |

- **Plan:** works out a plan with you and files it once you agree on its
  goals.
- **Execute:** builds the plans or tasks you name and brings plans back for
  review.
- **Triage:** walks through open, blocked, stale, and inbox items with you.

Each command loads its procedure from the server's `prime` tool, so
procedures update when you update the server. The commands are also skills,
so plain phrases like "let's plan this" or "triage the backlog" trigger the
same procedure.

The server also exposes `planning`, `execute` (taking comma-separated `ids`)
and `triage` as MCP prompts for clients that invoke prompts directly.

### Parallel execute runs

An execute run starts every ready task at once, each in its own git worktree
with a fresh subagent to build it. So the session needs a way to start
subagents. A lone task needs none: the session may build it itself.

- **Claude Code:** nothing to install. The run uses the built-in `Agent`
  tool.
- **pi:** install a subagent extension. pi has no subagent tool of its own,
  and `rotta setup pi` installs only the rotta extension. Without one, pi
  1.8.0 given two ready tasks stopped before claiming either and exited 0.
  The subagents extension in
  [pi-tools](https://github.com/michaeldwan/pi-tools) passed the same
  two-task test at commit `f23badc`. Its README installs it from a clone:

  ```sh
  git clone https://github.com/michaeldwan/pi-tools
  pi install "$PWD/pi-tools"
  ```

- **Antigravity:** nothing to install. The procedure tells it to use its
  `invoke_subagent` or `run_workflow` tool.
- **Codex:** rotta installs nothing for subagents and the procedure has no
  Codex-specific step, so a run uses whatever subagent tools the session has.
  No Codex requirement has been tested for this guide.
- **Other agents:** the session needs a subagent tool of its own.

## Who made each change

Every write records who made it in up to five fields (`created_by`,
`updated_by`, `claimed_by`):

- **user:** the email Access verified, lowercased.
- **host:** `ROTTA_HOST`, or the machine's hostname up to its first dot
  (`studio.local` gives `studio`).
- **agent:** the agent's MCP client name without its version
  (`codex-mcp-client` is recorded as `codex`; `antigravity-client` is
  recorded as `antigravity`).
- **model:** the model running the agent.
- **session:** the agent's session ID.

| Agent       | host                      | model                         | session                  |
| ----------- | ------------------------- | ----------------------------- | ------------------------ |
| Claude Code | `ROTTA_HOST`, or hostname | (not exposed)                 | Claude Code's session ID |
| Codex       | hostname                  | sent with each tool call      | sent with each tool call |
| pi          | `ROTTA_HOST`, or hostname | current model (`provider/id`) | pi's session ID          |
| Antigravity | `ROTTA_HOST`, or hostname | (not exposed)                 | sent with each tool call |

Claude Code gives the relay its session ID when it starts the relay, and no
model. Codex sends its session ID and model in each tool call's `_meta`;
Antigravity sends its conversation ID in each tool call's `_meta` (and does not
expose a session or model variable in the MCP server's environment). The pi
extension passes pi's session and model to the relay, and registers it again
when you switch models.

## Other agents

For an agent rotta has no integration for, the `generic` setup prints an MCP
server entry to add to the agent's configuration, and installs the
`rotta-plan`, `rotta-execute` and `rotta-triage` skills into the directory
the agent loads skills from:

```sh
rotta setup generic --skills-dir ~/.my-agent/skills
```

Setup prints the entry to add, which is the `generic` harness's
`steps.register.entry` in the `--json` report. It's a stdio server named
`rotta` that runs the [recorded command](#the-relay-record)
and arguments, then `mcp --harness generic`, such as
`/Users/alice/.local/share/rotta/bin/rotta mcp --harness generic`. It has
`XDG_CONFIG_HOME` in its environment when that's set. Replace `generic`
with the agent's name to give it hooks of its own under
`harness.<name>.hooks`.

**The project.** The relay [finds the project](#choose-a-project) from the
directory the agent starts it in, and the entry sets no `ROTTA_PROJECT`. A
client that doesn't start the server in the repo you're working in, such as
Claude Desktop, gets no project that way. Either add the project to the
entry by hand:

```json
{
  "mcpServers": {
    "rotta": {
      "type": "stdio",
      "command": "/Users/alice/.local/share/rotta/bin/rotta",
      "args": ["mcp", "--harness", "generic"],
      "env": { "ROTTA_PROJECT": "acme" }
    }
  }
}
```

or leave it out and have the agent pass `project` on each call. Without
either, the session still has every tool, and each call that needs a project
is refused with `no_project` and the fix.

**No skills directory.** Without `--skills-dir`, setup prints the entry and
installs no skills. Use the server's `planning`, `execute` and `triage`
[MCP prompts](#commands) instead, or ask the agent to call `prime` with the
procedure's topic.

`rotta uninstall --skills-dir <dir>` removes the skills, leaving any
that differ from the ones this version installs. Remove the server entry
yourself.

### Without the relay

A client that can't start a stdio server can speak MCP over Streamable HTTP
to `https://rotta.example.com/mcp` (exact path `/mcp`) directly. It then
sends what the relay would:

- **Headers:**
  - `X-Rotta-Project: <name>`, the session's project, following the
    [naming rules](#choose-a-project). Without it, or naming a project the
    server lacks, the client still gets the tools, and each call that needs a
    project is refused with the reason. An invalid name gets HTTP 400.
  - Optional: `X-Rotta-Hooks: {"after_task": "...", "after_run": "..."}`,
    the session's hooks as JSON with non-ASCII characters escaped as
    `\uXXXX`.
  - `Content-Type: application/json` and
    `Accept: application/json, text/event-stream` (Access requires
    `text/event-stream` for Streamable HTTP).
  - Optional: `X-Rotta-Host`, `X-Rotta-Session`, `X-Rotta-Model`.
- **Auth:** an unauthenticated request gets HTTP 401 with a
  `WWW-Authenticate` header pointing at Access's OAuth metadata. Clients
  register through dynamic client registration and complete a PKCE browser
  sign-in with a `localhost` or loopback redirect.

The server supports two MCP revisions:

- **`2025-11-25` (stateful sessions):** `initialize` negotiates down to
  `2025-11-25` for unknown versions. A session is pinned to its first
  `X-Rotta-Project`; switching projects returns 404.
- **`2026-07-28` (stateless):** requests carry `MCP-Protocol-Version`,
  `Mcp-Method`, `Mcp-Name` (for named calls), and `_meta` (`clientInfo`,
  `clientCapabilities`, protocol version). Header mismatches return JSON-RPC
  `-32020`. The relay uses this revision.

Requests outside a session without `MCP-Protocol-Version` get HTTP 400;
unsupported protocol versions return JSON-RPC `-32022` listing the supported
ones.

`initialize` and `server/discover` return the server's instructions, ending
with the active project (marked `(unknown)` when the server has no such
project). A call whose `project` argument names a different project from
`X-Rotta-Project` is refused. Tool outputs return both `structuredContent`
and JSON text (`prime` returns text only). Refusals return `isError: true`
with a JSON object holding `code`, `message`, and structured details.
