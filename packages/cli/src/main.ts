#!/usr/bin/env node
// The `rotta` CLI: copies whole projects between local SQLite files and a
// rotta Worker with push and pull; says which server, project and hooks a
// directory uses with identify, and edits the config file that decides them
// with config; signs in to a server for the relay with login and logout; and
// runs the relay a harness starts in each session with mcp; and connects this
// machine's harnesses to a server, once, with setup.
import { isLoopbackHost } from "@rotta/server";
import { Cause, Clock, Data, Effect, Exit, Option, Predicate } from "effect";
import { Argument, CliOutput, Command, Flag } from "effect/cli";
import { type ConfigKey, type ConfigScope, editConfig, hookNames, urlError } from "./config.ts";
import { originOf, removeSignIn, saveSignIn } from "./credentials.ts";
import { identify } from "./identify.ts";
import { layerServices, runMain } from "./platform.ts";
import { runRelay } from "./relay.ts";
import { runningCli, runSetup } from "./setup.ts";
import { resolveDirectory } from "./StoreDirectory.ts";
import { pullProject, pushProject } from "./transfer.ts";
import { version } from "./version.ts";

const dirFlag = Flag.String("dir").pipe(
  Flag.withDescription(
    "The store directory: config.json, directory.db, projects/<project>.db and backups/<project>/, a '/' in the project name written as '+'. Required, except from a checkout (bin/rotta-dev), where it defaults to the checkout's storage/dev.",
  ),
  Flag.optional,
);

/** A config, sign-in or setup failure, reported as its message alone. */
class CliError extends Data.TaggedError("CliError")<{ readonly message: string }> {}

const cliError = (error: unknown) => new CliError({ message: (error as Error).message });

/** Prints each value as one line of JSON on stdout. */
const printLines = (values: ReadonlyArray<unknown>) =>
  Effect.sync(() => {
    for (const value of values) process.stdout.write(`${JSON.stringify(value)}\n`);
  });

const withDirectory = <A, E, R>(
  dir: Option.Option<string>,
  run: (dir: string) => Effect.Effect<A, E, R>,
) => Effect.flatMap(resolveDirectory(Option.getOrUndefined(dir)), run);

const serverArgument = Argument.String("server").pipe(
  Argument.withDescription(
    "The hosted server's URL, such as https://rotta.example.com; only its origin is used. https, or http on loopback for a Worker under cf dev.",
  ),
);

/** The exit code of a command that ran to the end: 1 for a setup whose sign-in or a step failed. */
let successExit = 0;

/**
 * A push or pull that SIGINT or SIGTERM interrupts didn't finish, so the
 * process exits non-zero.
 */
let interruptedExit = 0;
const unfinishedWhenInterrupted = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.onInterrupt(effect, () =>
    Effect.sync(() => {
      interruptedExit = 1;
    }),
  );

const pushCommand = Command.make(
  "push",
  {
    dir: dirFlag,
    as: Flag.String("as").pipe(
      Flag.withDescription(
        "The hosted project to write. Without it, the hosted project takes the local project's own name.",
      ),
      Flag.optional,
    ),
    replace: Flag.Boolean("replace").pipe(
      Flag.withDescription(
        "Replace the hosted project's things, saving its rows first into a project database under backups/@hosted/<hosted project>/.",
      ),
      Flag.withDefault(false),
    ),
    snapshot: Flag.String("snapshot").pipe(
      Flag.withDescription(
        "Send this backup file instead of a fresh backup of <project>, which then names the hosted project unless --as does. A live database is refused: one in WAL mode, as a database in a store's projects/ is once a command has opened it.",
      ),
      Flag.optional,
    ),
    project: Argument.String("project").pipe(
      Argument.withDescription("The local project to send, by its name or one of its aliases."),
    ),
    server: serverArgument,
  },
  ({ dir, as, replace, snapshot, project, server }) =>
    withDirectory(dir, (dir) =>
      Effect.flatMap(
        unfinishedWhenInterrupted(
          pushProject({
            dir,
            project,
            server,
            as: Option.getOrUndefined(as),
            replace,
            snapshot: Option.getOrUndefined(snapshot),
          }),
        ),
        (result) => printLines([result]),
      ),
    ),
).pipe(
  Command.withDescription(
    "Copy a whole project from this store to a hosted rotta server, creating the hosted project if missing. Every row moves as it is, ids kept: things, edges, comments, goals, history, claims, summaries and the id counter. Nothing is merged, and aliases stay behind. The hosted project takes the local project's own name, whichever alias or case names it here, unless --as names it. Sends a fresh backup of the project, taken into backups/<project>/, retention included. A hosted project that already has things is refused, unchanged, unless --replace: that downloads its rows into backups/@hosted/<hosted project>/ first, by the hosted project's own name, then replaces them only if they haven't changed since. Pushing that file with --snapshot and --replace puts them back. Nothing prunes it: it stays until you delete it. Refused too when the two ends have run different migrations; the message says which is behind. A server that isn't on loopback signs you in through the browser on every run, and no token is kept. A request the server doesn't answer within 10 minutes is given up on. Prints one JSON line: project, the hosted project by its own name; server; from, the local project (not with --snapshot); snapshot, the file sent; rows, the count per table; and saved, the file holding the rows a replace replaced.",
  ),
);

const pullCommand = Command.make(
  "pull",
  {
    dir: dirFlag,
    as: Flag.String("as").pipe(
      Flag.withDescription(
        "The local project to write, by its name or one of its aliases. Without it, the local project takes the hosted project's own name.",
      ),
      Flag.optional,
    ),
    replace: Flag.Boolean("replace").pipe(
      Flag.withDescription(
        "Replace the local project's things, backing it up first into its own backups/<project>/ with reason prepull.",
      ),
      Flag.withDefault(false),
    ),
    project: Argument.String("project").pipe(
      Argument.withDescription("The hosted project to copy, by its name or one of its aliases."),
    ),
    server: serverArgument,
  },
  ({ dir, as, replace, project, server }) =>
    withDirectory(dir, (dir) =>
      Effect.flatMap(
        unfinishedWhenInterrupted(
          pullProject({ dir, project, server, as: Option.getOrUndefined(as), replace }),
        ),
        (result) => printLines([result]),
      ),
    ),
).pipe(
  Command.withDescription(
    "Copy a whole project from a hosted rotta server into this store, creating and registering the local project if missing. Every row moves as it is, ids kept, and nothing is merged; aliases stay behind. The local project takes the hosted project's own name, whichever alias or case names it on the server, unless --as names it; either way a name or alias this store already has, in any case, is that project. A local project that already has things is refused, unchanged, unless --replace: that backs it up first into the local project's backups/<project>/, then replaces its rows in one transaction only if they haven't changed since the backup. Retention never deletes that prepull backup: it stays until you delete it. Refused too when the hosted project doesn't exist, and when the two ends have run different migrations; the message says which is behind. A server that isn't on loopback signs you in through the browser on every run, and no token is kept. A request the server doesn't answer within 10 minutes is given up on. Prints one JSON line: project, the local project by its own name; server; from, the hosted project by its own name; database; created; rows, the count per table; and saved, the backup holding the rows a replace replaced.",
  ),
);

const identifyCommand = Command.make(
  "identify",
  {
    harness: Flag.String("harness").pipe(
      Flag.withDescription(
        "The harness to resolve for, as a relay registered with --harness is, instead of detecting it.",
      ),
      Flag.optional,
    ),
    directory: Argument.String("directory").pipe(
      Argument.withDescription("The directory to resolve for. Default: the current directory."),
      Argument.optional,
    ),
  },
  ({ harness, directory }) =>
    Effect.flatMap(
      identify({ cwd: Option.getOrUndefined(directory), harness: Option.getOrUndefined(harness) }),
      (identity) =>
        Effect.sync(() => process.stdout.write(`${JSON.stringify(identity, null, 2)}\n`)),
    ),
).pipe(
  Command.withDescription(
    'Print, as JSON, which rotta server and project a directory uses, who is calling, and which hooks apply. Reads only local files, git, the environment and the process table; never the network. url: ROTTA_MCP_URL, else the longest matching `paths` rule with a url, else the config file\'s url. project: ROTTA_PROJECT, else the longest matching `paths` rule with a project, else `git config rotta.project`, else the `origin` remote\'s repository name. host: ROTTA_HOST, else the hostname up to its first dot. harness: --harness, else the nearest Claude Code, Codex or pi among the parent processes, with its session and model where it sets them. hooks: the config file\'s hooks, then the harness\'s (harness.<name>.hooks), then each matching `paths` rule\'s from the broadest, each replacing only the hooks it names. The config file is $XDG_CONFIG_HOME/rotta/config.json, else ~/.config/rotta/config.json: {"url": ..., "hooks": {"after_task": ..., "after_run": ...}, "harness": {"codex": {"hooks": ...}}, "paths": {"~/src/acme": {"url": ..., "project": ..., "hooks": ...}}}. A value not found carries `missing`, what\'s missing, and `fix`, how to supply it; `ready` is true when both url and project were found. Exits 0 either way.',
  ),
);

const pathFlag = (description: string) =>
  Flag.String("path").pipe(Flag.withDescription(description), Flag.optional);

const harnessFlag = Flag.String("harness").pipe(
  Flag.withDescription(
    "Set it for one harness, by the name `rotta identify` reports, such as claude-code, codex or pi.",
  ),
  Flag.optional,
);

/** Sets or removes one value in the config file and prints where. */
const changeConfig = (key: ConfigKey, value: string | undefined, scope: ConfigScope) =>
  editConfig(key, value, scope).pipe(
    Effect.mapError(cliError),
    Effect.flatMap(({ file, at, value: stored, changed }) =>
      printLines([{ file, at, ...(stored !== undefined ? { value: stored } : {}), changed }]),
    ),
  );

/** The directory a project is set for: the one given, else the current one. */
const projectPath = (path: Option.Option<string>) => Option.getOrElse(path, () => process.cwd());

const urlPathDescription =
  "Set it for this directory and everything under it, in its `paths` rule. Default: the config file's top-level url.";
const projectPathDescription =
  "The directory whose `paths` rule names the project, for it and everything under it. Default: the current directory.";
const hookPathDescription =
  "Set it for this directory and everything under it, in its `paths` rule, rather than for every directory.";

const hookArgument = Argument.Literals("hook", hookNames).pipe(
  Argument.withDescription("The hook: after_task or after_run."),
);

const configSetCommand = Command.make("set").pipe(
  Command.withDescription(
    "Set a value in the config file, creating the file if missing and keeping the rest of it. Prints one JSON line: file, at (where in the file), value and changed.",
  ),
  Command.withSubcommands([
    Command.make(
      "url",
      {
        path: pathFlag(urlPathDescription),
        url: Argument.String("url").pipe(
          Argument.withDescription(
            "The rotta server's MCP URL, such as https://rotta.example.com/mcp.",
          ),
        ),
      },
      ({ path, url }) => changeConfig("url", url, { path: Option.getOrUndefined(path) }),
    ).pipe(Command.withDescription("Set the server URL, for every directory or for one tree.")),
    Command.make(
      "project",
      {
        path: pathFlag(projectPathDescription),
        project: Argument.String("project").pipe(Argument.withDescription("The project's name.")),
      },
      ({ path, project }) => changeConfig("project", project, { path: projectPath(path) }),
    ).pipe(
      Command.withDescription(
        "Set the project for a directory tree. It beats `git config rotta.project` and the origin remote; ROTTA_PROJECT beats it.",
      ),
    ),
    Command.make(
      "hook",
      {
        path: pathFlag(hookPathDescription),
        harness: harnessFlag,
        hook: hookArgument,
        prompt: Argument.String("prompt").pipe(
          Argument.withDescription(
            'What the agent runs at that point, such as "Run the code-review skill". An empty prompt sets the hook to nothing.',
          ),
        ),
      },
      ({ path, harness, hook, prompt }) =>
        changeConfig(hook, prompt, {
          path: Option.getOrUndefined(path),
          harness: Option.getOrUndefined(harness),
        }),
    ).pipe(
      Command.withDescription(
        "Set a hook the implementing and executing procedures name: for every session, for one harness (--harness) or for one directory tree (--path).",
      ),
    ),
  ]),
);

const configUnsetCommand = Command.make("unset").pipe(
  Command.withDescription(
    "Remove a value from the config file, keeping the rest of it. Prints one JSON line: file, at (where in the file) and changed.",
  ),
  Command.withSubcommands([
    Command.make("url", { path: pathFlag(urlPathDescription) }, ({ path }) =>
      changeConfig("url", undefined, { path: Option.getOrUndefined(path) }),
    ).pipe(Command.withDescription("Remove the server URL, for every directory or for one tree.")),
    Command.make("project", { path: pathFlag(projectPathDescription) }, ({ path }) =>
      changeConfig("project", undefined, { path: projectPath(path) }),
    ).pipe(Command.withDescription("Remove the project set for a directory tree.")),
    Command.make(
      "hook",
      { path: pathFlag(hookPathDescription), harness: harnessFlag, hook: hookArgument },
      ({ path, harness, hook }) =>
        changeConfig(hook, undefined, {
          path: Option.getOrUndefined(path),
          harness: Option.getOrUndefined(harness),
        }),
    ).pipe(Command.withDescription("Remove a hook, for every session, one harness or one tree.")),
  ]),
);

const configCommand = Command.make("config").pipe(
  Command.withDescription(
    "Change the config file `rotta identify` and the relay read: $XDG_CONFIG_HOME/rotta/config.json, else ~/.config/rotta/config.json.",
  ),
  Command.withSubcommands([configSetCommand, configUnsetCommand]),
);

/** The URL a login or logout is for: the one given, else the current directory's. */
const serverUrl = (given: Option.Option<string>) =>
  Effect.gen(function* () {
    if (Option.isSome(given)) {
      const url = given.value;
      const problem = urlError(url);
      if (problem === undefined) return url;
      return yield* new CliError({ message: problem });
    }
    const { url } = yield* identify({ processes: Effect.succeed(undefined) });
    if (url.value !== undefined) return url.value;
    return yield* new CliError({ message: `${url.missing}; ${url.fix}, or pass the URL` });
  });

const urlArgument = Argument.String("url").pipe(
  Argument.withDescription(
    "The server's URL, such as https://rotta.example.com/mcp; only its origin is used. Default: the one `rotta identify` resolves here.",
  ),
  Argument.optional,
);

const loginCommand = Command.make("login", { url: urlArgument }, ({ url: given }) =>
  Effect.gen(function* () {
    const url = yield* serverUrl(given);
    const server = originOf(url);
    if (isLoopbackHost(new URL(url).host)) {
      return yield* printLines([
        { server, signed_in: false, reason: "a loopback server needs no sign-in" },
      ]);
    }
    const signedIn = yield* Effect.promise(() => import("./signIn.ts")).pipe(
      Effect.flatMap(({ signIn }) => signIn(server, { refresh: true })),
      Effect.mapError((error) => new CliError({ message: `sign-in failed: ${error.message}` })),
    );
    const file = yield* saveSignIn(url, signedIn).pipe(Effect.mapError(cliError));
    const now = yield* Clock.currentTimeMillis;
    const { expires_in, refresh_token } = signedIn.tokens;
    yield* printLines([
      {
        server,
        signed_in: true,
        file,
        ...(expires_in !== undefined
          ? { expires_at: new Date(now + expires_in * 1000).toISOString() }
          : {}),
        refreshable: refresh_token !== undefined,
      },
    ]);
  }),
).pipe(
  Command.withDescription(
    "Sign in to a rotta server in the browser and store the sign-in for the relay that every connected harness runs, so one sign-in serves every session. Stored by the server's origin in credentials.json beside the config file, readable only by you, with the refresh token that keeps it current. A loopback server needs no sign-in. Prints one JSON line: server, signed_in, file, expires_at and refreshable.",
  ),
);

const logoutCommand = Command.make("logout", { url: urlArgument }, ({ url: given }) =>
  Effect.gen(function* () {
    const url = yield* serverUrl(given);
    const removed = yield* removeSignIn(url).pipe(Effect.mapError(cliError));
    yield* printLines([{ server: originOf(url), removed }]);
  }),
).pipe(
  Command.withDescription(
    "Forget the stored sign-in for a rotta server. Prints one JSON line: server, and removed, whether there was one.",
  ),
);

const mcpCommand = Command.make(
  "mcp",
  {
    harness: Flag.String("harness").pipe(
      Flag.withDescription(
        "The harness that starts the relay, such as claude-code, codex or pi, instead of detecting it. Its session and model come from that harness's variables.",
      ),
      Flag.optional,
    ),
  },
  ({ harness }) => runRelay({ harness: Option.getOrUndefined(harness) }),
).pipe(
  Command.withDescription(
    "Run the rotta MCP server over stdio, for a harness to start in each session's directory. It relays every request to the server `rotta identify` resolves there: the server's instructions, tools and prompts, and each call in the project its `project` argument names, else the directory's. It signs requests in with `rotta login`'s stored sign-in, refreshing it as needed, and sends the session, model and hooks resolved for the harness. The server, project and hooks are resolved again for every call, so a change takes effect without restarting the session. When the server can't be reached, it lists the tools built into the CLI. Each problem (no URL, not signed in, server unreachable, no or unknown project) comes back as the call's result, saying how to fix it.",
  ),
);

const setupCommand = Command.make(
  "setup",
  {
    url: Flag.String("url").pipe(
      Flag.withDescription(
        "The rotta server's MCP URL, such as https://rotta.example.com/mcp (a URL with no path gets /mcp), saved as the config file's url. Default: the URL already configured.",
      ),
      Flag.optional,
    ),
    from: Flag.String("from").pipe(
      Flag.withDescription(
        "Install the integrations from this rotta checkout instead of the published ones (the GitHub marketplace for Claude Code and Codex, npm for pi), such as to try a branch's integrations in a scratch home.",
      ),
      Flag.optional,
    ),
    skillsDir: Flag.String("skills-dir").pipe(
      Flag.withDescription(
        "For the generic adapter: the directory your agent loads skills from, to install rotta-plan, rotta-execute and rotta-triage into.",
      ),
      Flag.optional,
    ),
    remove: Flag.Boolean("remove").pipe(
      Flag.withDescription(
        "Take the harnesses' rotta registrations and integrations out instead. Leaves the config file, the sign-in and the copied binary alone.",
      ),
      Flag.withDefault(false),
    ),
    harnesses: Argument.String("harness").pipe(
      Argument.withDescription(
        "The harnesses to set up: claude-code, codex, pi, or generic for any other agent. Default: every one installed, except generic.",
      ),
      Argument.variadic(),
    ),
  },
  ({ url, from, skillsDir, remove, harnesses }) =>
    Effect.flatMap(runningCli(), (cli) =>
      runSetup({
        harnesses,
        url: Option.getOrUndefined(url),
        from: Option.getOrUndefined(from),
        skillsDir: Option.getOrUndefined(skillsDir),
        remove,
        cli,
      }),
    ).pipe(
      Effect.mapError(cliError),
      Effect.flatMap((report) =>
        Effect.sync(() => {
          process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
          if (!report.ok) successExit = 1;
        }),
      ),
    ),
).pipe(
  Command.withDescription(
    "Connect this machine's harnesses to a rotta server, once: save the server URL in the config file, sign in when the server needs it (a loopback server doesn't), set up each harness (register the relay with it and install its skills or commands), and record the command a harness starts the relay (`rotta mcp`) with. The command is this binary, copied to $XDG_DATA_HOME/rotta/bin/rotta, else ~/.local/share/rotta/bin/rotta, so it keeps working when the package manager's copy is upgraded or removed; run from a checkout, it's the Node and script running it. The config file's relay holds it, as {\"command\": <path>, \"args\": [...]}, and so does the relay file beside it, as a command= line and an arg= line per argument. Sets up the harnesses named, else every one installed. The generic adapter prints a stdio MCP entry for any other agent and installs the skills into --skills-dir. It records the command after setting up the harnesses, and only once each harness's rotta integration is on this CLI's release: until then it keeps the record it found, which those integrations read, and the harness's version step fails with the versions and the fix. A CLI run from source, and --from, report the versions without comparing them. Running it again changes only what's out of date; run it after upgrading the CLI to copy the new binary into place. Prints, as JSON, what it did: config, url, sign_in, relay (the command and args, whether they or the copy changed, copied_from, the binary it copied, and not_recorded, why it kept the record it found), source, and for each harness whether it was found, each step's status (changed, unchanged, manual, skipped or failed) and detail, and its integration's installed and expected version. Exits 1 when the sign-in or a step failed, or a harness named isn't installed.",
  ),
);

const rotta = Command.make("rotta").pipe(
  Command.withSubcommands([
    pushCommand,
    pullCommand,
    identifyCommand,
    configCommand,
    loginCommand,
    logoutCommand,
    mcpCommand,
    setupCommand,
  ]),
);

// A failure the CLI expects (a refused store, a refused transfer) prints its message;
// anything else prints its whole cause.
const report = (cause: Cause.Cause<unknown>) => {
  const error = Cause.squash(cause);
  const expected =
    Predicate.isTagged(error, "StoreError") ||
    Predicate.isTagged(error, "BackupError") ||
    Predicate.isTagged(error, "DatabaseOpenError") ||
    Predicate.isTagged(error, "DatabaseTooNewError") ||
    Predicate.isTagged(error, "UnknownMigrationError") ||
    Predicate.isTagged(error, "SkippedMigrationError") ||
    Predicate.isTagged(error, "TransferError") ||
    Predicate.isTagged(error, "InvalidNameError") ||
    Predicate.isTagged(error, "NameTakenError") ||
    Predicate.isTagged(error, "ProjectNotFoundError") ||
    Predicate.isTagged(error, "AliasNotFoundError") ||
    Predicate.isTagged(error, "CliError");
  process.stderr.write(
    `rotta: ${expected ? (error as unknown as Error).message : Cause.pretty(cause)}\n`,
  );
};

Effect.flatMap(version, (version) => Command.run(rotta, { version })).pipe(
  // `rotta --version` prints `rotta <version>`, without the default's `v`
  // before a version that may be `dev <commit> <time>`.
  Effect.provide(
    CliOutput.layer({
      ...CliOutput.defaultFormatter(),
      formatVersion: (name, version) => `${name} ${version}`,
    }),
  ),
  Effect.provide(layerServices),
  runMain({
    disableErrorReporting: true,
    // Interrupting a push or pull is a failure (`interruptedExit`).
    teardown: (exit, onExit) => {
      if (Exit.isSuccess(exit)) return onExit(successExit);
      if (Cause.hasInterruptsOnly(exit.cause)) return onExit(interruptedExit);
      // The CLI module renders its own parse errors and help.
      if (!Predicate.isTagged(Cause.squash(exit.cause), "ShowHelp")) report(exit.cause);
      onExit(1);
    },
  }),
);
