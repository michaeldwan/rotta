#!/usr/bin/env node
// The `rotta` CLI: connects this machine's harnesses to a server, once,
// with setup; shows what they're connected to, and whether it works, with
// status; finds and fixes what's broken with doctor; signs in to a server for the relay with login and logout; edits
// the config file that decides a directory's server, project and
// hooks with config; takes rotta off the machine, or out of some agents,
// with uninstall; and copies whole projects between local SQLite files
// and a rotta Worker with push and pull. Two commands are for agents and
// harnesses, and stay out of help: identify says which server, project and
// hooks a directory uses, and mcp runs the relay a harness starts in each
// session. Each command prints readable text, or JSON for agents
// (output.ts); help's layout is in help.ts, and the detail in
// docs/connect-agents.md.
import { isLoopbackHost } from "@rotta/server";
import { Cause, Clock, Data, Effect, Exit, Option, Predicate } from "effect";
import { Argument, Command, Flag, Prompt, TerminalCapabilities } from "effect/cli";
import * as Terminal from "effect/Terminal";
import { type ConfigKey, type ConfigScope, editConfig, hookNames, urlError } from "./config.ts";
import { originOf, removeSignIn, saveSignIn } from "./credentials.ts";
import { type FixMode, runDoctor } from "./doctor.ts";
import { layerBuiltIns, layerFormatter } from "./help.ts";
import { detectHarness, identify } from "./identify.ts";
import { jsonFlag, printResult, printsJson, textStyle } from "./output.ts";
import { layerServices, runMain } from "./platform.ts";
import {
  configText,
  doctorText,
  loginText,
  logoutText,
  pullText,
  pushText,
  setupText,
  statusText,
  uninstallText,
} from "./readable.ts";
import { runRelay } from "./relay.ts";
import { runningCli, runSetup } from "./setup.ts";
import { runStatus } from "./status.ts";
import { resolveDirectory } from "./StoreDirectory.ts";
import { pullProject, pushProject } from "./transfer.ts";
import { runUninstall } from "./uninstall.ts";
import { version } from "./version.ts";

/** A config, sign-in or setup failure, reported as its message alone. */
class CliError extends Data.TaggedError("CliError")<{ readonly message: string }> {}

const cliError = (error: unknown) => new CliError({ message: (error as Error).message });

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

// ---------------------------------------------------------------------------
// Set up: setup, login, logout, config and uninstall

const setupCommand = Command.make(
  "setup",
  {
    url: Flag.String("url").pipe(
      Flag.withMetavar("<url>"),
      Flag.withDescription("The server's URL. Default: the one already set"),
      Flag.optional,
    ),
    from: Flag.String("from").pipe(
      Flag.withMetavar("<checkout>"),
      Flag.withDescription("Install the integrations from a rotta checkout"),
      Flag.optional,
    ),
    skillsDir: Flag.String("skills-dir").pipe(
      Flag.withMetavar("<dir>"),
      Flag.withDescription("Where generic installs the skills"),
      Flag.optional,
    ),
    harnesses: Argument.String("harness").pipe(
      Argument.withDescription(
        "claude-code, codex, pi, antigravity or generic. Default: every one installed",
      ),
      Argument.variadic(),
    ),
  },
  ({ url, from, skillsDir, harnesses }) =>
    Effect.flatMap(runningCli(), (cli) =>
      runSetup({
        harnesses,
        url: Option.getOrUndefined(url),
        from: Option.getOrUndefined(from),
        skillsDir: Option.getOrUndefined(skillsDir),
        cli,
      }),
    ).pipe(
      Effect.mapError(cliError),
      Effect.tap((report) =>
        Effect.sync(() => {
          if (!report.ok) successExit = 1;
        }),
      ),
      Effect.flatMap((report) => printResult(report, setupText, { indent: true })),
    ),
).pipe(
  Command.withShortDescription("Connect your agents to a server"),
  Command.withDescription(
    "Connect this machine's agents to a rotta server: save its URL, sign in, and install each agent's rotta integration. Run it again after upgrading the CLI.",
  ),
  Command.withExamples([
    {
      command: "rotta setup --url https://rotta.example.com",
      description: "Connect every agent on this machine",
    },
    {
      command: "rotta setup generic --skills-dir ~/.my-agent/skills",
      description: "Print an MCP server entry for any other agent, and install the skills",
    },
  ]),
);

const uninstallCommand = Command.make(
  "uninstall",
  {
    skillsDir: Flag.String("skills-dir").pipe(
      Flag.withMetavar("<dir>"),
      Flag.withDescription(
        "Remove the skills `setup generic --skills-dir` put there. Alone, it removes only those",
      ),
      Flag.optional,
    ),
    harnesses: Argument.String("harness").pipe(
      Argument.withDescription(
        "claude-code, codex, pi, antigravity or generic, to take rotta out of those agents only. Default: every one installed, and rotta's files",
      ),
      Argument.variadic(),
    ),
  },
  ({ skillsDir, harnesses }) =>
    Effect.flatMap(runningCli(), (cli) =>
      runUninstall({ harnesses, skillsDir: Option.getOrUndefined(skillsDir), cli }),
    ).pipe(
      Effect.mapError(cliError),
      Effect.tap((report) =>
        Effect.sync(() => {
          if (!report.ok) successExit = 1;
        }),
      ),
      Effect.flatMap((report) => printResult(report, uninstallText, { indent: true })),
    ),
).pipe(
  Command.withShortDescription("Remove rotta from this machine"),
  Command.withDescription(
    "Remove rotta from this machine without asking: every agent's rotta integration, the config file, the sign-ins, and the rotta binary that setup or install.sh put in place. A CLI that npm, pnpm or mise installed is left, with the command that removes it. Name agents to take rotta out of those only, keeping the rest.",
  ),
  Command.withExamples([
    { command: "rotta uninstall", description: "Remove rotta from every agent and this machine" },
    {
      command: "rotta uninstall codex",
      description: "Take rotta out of Codex, keeping the config file, sign-ins and binary",
    },
    {
      command: "rotta uninstall --skills-dir ~/.my-agent/skills",
      description: "Remove the skills setup copied for another agent",
    },
  ]),
);

const statusCommand = Command.make(
  "status",
  {
    directory: Argument.String("directory").pipe(
      Argument.withDescription("The directory whose project to check. Default: the current one"),
      Argument.optional,
    ),
  },
  ({ directory }) =>
    Effect.flatMap(runStatus({ cwd: Option.getOrUndefined(directory) }), (report) =>
      printResult(report, statusText, { indent: true }),
    ),
).pipe(
  Command.withShortDescription("Show what this machine is connected to"),
  Command.withDescription(
    "Show the CLI's version, the server this directory uses and whether it answers, the sign-in, the directory's project, and each agent's rotta integration. Changes nothing.",
  ),
  Command.withExamples([
    { command: "rotta status", description: "Check this directory's connection" },
    {
      command: "rotta status ~/src/acme",
      description: "Check the server and project another directory uses",
    },
  ]),
);

const doctorCommand = Command.make(
  "doctor",
  {
    fix: Flag.Boolean("fix").pipe(
      Flag.withDescription("Apply every fix it can make, without asking"),
      Flag.withDefault(false),
    ),
    directory: Argument.String("directory").pipe(
      Argument.withDescription("The directory whose project to check. Default: the current one"),
      Argument.optional,
    ),
  },
  ({ fix, directory }) =>
    Effect.gen(function* () {
      // It asks before each fix only where a person can answer: at a
      // terminal, printing text, with no agent among its parents. An agent,
      // even one that asked for text, or --json, gets the report alone.
      const json = yield* printsJson(yield* jsonFlag);
      const { canPrompt, canColor } = yield* TerminalCapabilities.TerminalCapabilities;
      const asks = !json && canPrompt && (yield* detectHarness()).name === "unknown";
      const mode: FixMode = fix ? "all" : asks ? "ask" : "none";
      const terminal = yield* Terminal.Terminal;
      const cli = Option.getOrUndefined(yield* Effect.option(runningCli()));
      let shown = false;
      const report = yield* runDoctor({
        cwd: Option.getOrUndefined(directory),
        fix: mode,
        cli,
        beforeAsking: (report) =>
          Effect.sync(() => {
            shown = true;
            process.stdout.write(`${doctorText(report, textStyle(canColor))}\n\n`);
          }),
        confirm: (check) =>
          Prompt.Confirm({ message: `${check.title}: ${check.repair}?`, initial: true }).pipe(
            Effect.provideService(Terminal.Terminal, terminal),
            Effect.orElseSucceed(() => false),
          ),
      });
      if (!report.ok) successExit = 1;
      // Asked, and said no to every fix: the report shown before the questions still stands.
      if (shown && report.fixes.every((each) => each.status === "declined")) return;
      yield* printResult(report, doctorText, { indent: true });
    }),
).pipe(
  Command.withShortDescription("Find and fix connection problems"),
  Command.withDescription(
    "Run every check status runs, and more: the relay agents start, Codex's registration, each integration's version, the server's release, the config and credentials files, and a project's .mcp.json. At a terminal it asks before each fix it can make; --fix makes them without asking. Exits 1 while a problem is left.",
  ),
  Command.withExamples([
    { command: "rotta doctor", description: "Check everything, and fix problems as you say" },
    { command: "rotta doctor --fix", description: "Fix every problem it can, without asking" },
    {
      command: "rotta doctor --json",
      description: "Report each check as JSON, fixing nothing",
    },
  ]),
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
  Argument.withDescription("The server's URL. Default: the one this directory uses"),
  Argument.optional,
);

const loginCommand = Command.make("login", { url: urlArgument }, ({ url: given }) =>
  Effect.gen(function* () {
    const url = yield* serverUrl(given);
    const server = originOf(url);
    if (isLoopbackHost(new URL(url).host)) {
      return yield* printResult(
        { server, signed_in: false, reason: "a loopback server needs no sign-in" } as const,
        loginText,
      );
    }
    const signedIn = yield* Effect.promise(() => import("./signIn.ts")).pipe(
      Effect.flatMap(({ signIn }) => signIn(server, { refresh: true })),
      Effect.mapError((error) => new CliError({ message: `sign-in failed: ${error.message}` })),
    );
    const file = yield* saveSignIn(url, signedIn).pipe(Effect.mapError(cliError));
    const now = yield* Clock.currentTimeMillis;
    const { expires_in, refresh_token } = signedIn.tokens;
    yield* printResult(
      {
        server,
        signed_in: true,
        file,
        ...(expires_in !== undefined
          ? { expires_at: new Date(now + expires_in * 1000).toISOString() }
          : {}),
        refreshable: refresh_token !== undefined,
      } as const,
      loginText,
    );
  }),
).pipe(
  Command.withShortDescription("Sign in to a server"),
  Command.withDescription(
    "Sign in to a rotta server in the browser. One sign-in serves every agent session.",
  ),
  Command.withExamples([
    { command: "rotta login", description: "Sign in to the server this directory uses" },
    {
      command: "rotta login https://rotta-team.example.com",
      description: "Sign in to another server, such as one a directory's config uses",
    },
  ]),
);

const logoutCommand = Command.make("logout", { url: urlArgument }, ({ url: given }) =>
  Effect.gen(function* () {
    const url = yield* serverUrl(given);
    const removed = yield* removeSignIn(url).pipe(Effect.mapError(cliError));
    yield* printResult({ server: originOf(url), removed }, logoutText);
  }),
).pipe(
  Command.withShortDescription("Forget a server's sign-in"),
  Command.withDescription("Forget the sign-in stored for a rotta server."),
);

const pathFlag = (description: string) =>
  Flag.String("path").pipe(
    Flag.withMetavar("<dir>"),
    Flag.withDescription(description),
    Flag.optional,
  );

/** `--harness`, for a hook that one agent's sessions get; `verb` is "Set" or "Remove". */
const harnessFlag = (verb: string) =>
  Flag.String("harness").pipe(
    Flag.withMetavar("<name>"),
    Flag.withDescription(
      `${verb} it for one agent: claude-code, codex, pi, antigravity or another`,
    ),
    Flag.optional,
  );

/** Sets or removes one value in the config file and prints where. */
const changeConfig = (key: ConfigKey, value: string | undefined, scope: ConfigScope) =>
  editConfig(key, value, scope).pipe(
    Effect.mapError(cliError),
    Effect.flatMap(({ file, at, value: stored, changed }) =>
      printResult(
        { file, at, ...(stored !== undefined ? { value: stored } : {}), changed },
        configText,
      ),
    ),
  );

/** The directory a project is set for: the one given, else the current one. */
const projectPath = (path: Option.Option<string>) => Option.getOrElse(path, () => process.cwd());

/** `--path`'s description for a URL or hook; `verb` is "Set" or "Remove". */
const treeDescription = (verb: string) =>
  `${verb} it for this directory tree. Default: every directory`;
const projectPathDescription = "The directory tree. Default: the current directory";

const hookArgument = Argument.Literals("hook", hookNames).pipe(
  Argument.withDescription("after_task or after_run"),
);

const configSetCommand = Command.make("set").pipe(
  Command.withShortDescription("Set a value"),
  Command.withDescription("Set a value in the config file."),
  Command.withSubcommands([
    Command.make(
      "url",
      {
        path: pathFlag(treeDescription("Set")),
        url: Argument.String("url").pipe(Argument.withDescription("The server's URL")),
      },
      ({ path, url }) => changeConfig("url", url, { path: Option.getOrUndefined(path) }),
    ).pipe(
      Command.withShortDescription("Set the server URL"),
      Command.withDescription("Set the server URL, for every directory or for one tree."),
    ),
    Command.make(
      "project",
      {
        path: pathFlag(projectPathDescription),
        project: Argument.String("project").pipe(Argument.withDescription("The project's name")),
      },
      ({ path, project }) => changeConfig("project", project, { path: projectPath(path) }),
    ).pipe(
      Command.withShortDescription("Set a directory's project"),
      Command.withDescription("Set the project for a directory tree."),
    ),
    Command.make(
      "hook",
      {
        path: pathFlag(treeDescription("Set")),
        harness: harnessFlag("Set"),
        hook: hookArgument,
        prompt: Argument.String("prompt").pipe(
          Argument.withDescription("What the agent does then. Empty turns the hook off"),
        ),
      },
      ({ path, harness, hook, prompt }) =>
        changeConfig(hook, prompt, {
          path: Option.getOrUndefined(path),
          harness: Option.getOrUndefined(harness),
        }),
    ).pipe(
      Command.withShortDescription("Set a hook"),
      Command.withDescription(
        "Set a hook, a step the implementing and executing procedures add: for every session, one agent or one directory tree.",
      ),
    ),
  ]),
);

const configUnsetCommand = Command.make("unset").pipe(
  Command.withShortDescription("Remove a value"),
  Command.withDescription("Remove a value from the config file."),
  Command.withSubcommands([
    Command.make("url", { path: pathFlag(treeDescription("Remove")) }, ({ path }) =>
      changeConfig("url", undefined, { path: Option.getOrUndefined(path) }),
    ).pipe(
      Command.withShortDescription("Remove the server URL"),
      Command.withDescription("Remove the server URL, for every directory or for one tree."),
    ),
    Command.make("project", { path: pathFlag(projectPathDescription) }, ({ path }) =>
      changeConfig("project", undefined, { path: projectPath(path) }),
    ).pipe(
      Command.withShortDescription("Remove a directory's project"),
      Command.withDescription("Remove the project set for a directory tree."),
    ),
    Command.make(
      "hook",
      {
        path: pathFlag(treeDescription("Remove")),
        harness: harnessFlag("Remove"),
        hook: hookArgument,
      },
      ({ path, harness, hook }) =>
        changeConfig(hook, undefined, {
          path: Option.getOrUndefined(path),
          harness: Option.getOrUndefined(harness),
        }),
    ).pipe(
      Command.withShortDescription("Remove a hook"),
      Command.withDescription("Remove a hook, for every session, one agent or one tree."),
    ),
  ]),
);

const configCommand = Command.make("config").pipe(
  Command.withShortDescription("Change settings"),
  Command.withDescription(
    "Change the rotta config file: the server URL, a directory's project, and hooks.",
  ),
  Command.withSubcommands([configSetCommand, configUnsetCommand]),
  Command.withExamples([
    {
      command: "rotta config set url https://rotta.example.com",
      description: "Use this server everywhere",
    },
    {
      command: "rotta config set project acme --path ~/src/acme",
      description: "Use the project acme for every repo under ~/src/acme",
    },
    {
      command: 'rotta config set hook after_run "Run the code-review skill"',
      description: "Review the whole change at the end of every execute run",
    },
    { command: "rotta config unset project", description: "Forget this directory's project" },
  ]),
);

// ---------------------------------------------------------------------------
// Projects: push and pull

const dirFlag = Flag.String("dir").pipe(
  Flag.withMetavar("<dir>"),
  Flag.withDescription("The local store directory (required)"),
  Flag.optional,
);

const withDirectory = <A, E, R>(
  dir: Option.Option<string>,
  run: (dir: string) => Effect.Effect<A, E, R>,
) => Effect.flatMap(resolveDirectory(Option.getOrUndefined(dir)), run);

const serverArgument = Argument.String("server").pipe(Argument.withDescription("The server's URL"));

const pushCommand = Command.make(
  "push",
  {
    dir: dirFlag,
    as: Flag.String("as").pipe(
      Flag.withMetavar("<project>"),
      Flag.withDescription("The server's project to write. Default: the local name"),
      Flag.optional,
    ),
    replace: Flag.Boolean("replace").pipe(
      Flag.withDescription("Replace a project that has things, saving its rows first"),
      Flag.withDefault(false),
    ),
    snapshot: Flag.String("snapshot").pipe(
      Flag.withMetavar("<file>"),
      Flag.withDescription("Send this backup file instead"),
      Flag.optional,
    ),
    project: Argument.String("project").pipe(Argument.withDescription("The local project")),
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
        (result) => printResult(result, pushText),
      ),
    ),
).pipe(
  Command.withShortDescription("Copy a local project to a server"),
  Command.withDescription(
    "Copy a whole project from a local store to a rotta server, with its ids and history.",
  ),
  Command.withExamples([
    {
      command: "rotta push acme/web https://rotta.example.com --dir ~/rotta-scratch",
      description: "Copy ~/rotta-scratch/projects/acme+web.db to the server",
    },
    {
      command:
        "rotta push acme/web https://rotta.example.com --as acme/archive --dir ~/rotta-scratch",
      description: "Write it under another name",
    },
  ]),
);

const pullCommand = Command.make(
  "pull",
  {
    dir: dirFlag,
    as: Flag.String("as").pipe(
      Flag.withMetavar("<project>"),
      Flag.withDescription("The local project to write. Default: the server's name"),
      Flag.optional,
    ),
    replace: Flag.Boolean("replace").pipe(
      Flag.withDescription("Replace a local project that has things, backing it up first"),
      Flag.withDefault(false),
    ),
    project: Argument.String("project").pipe(Argument.withDescription("The server's project")),
    server: serverArgument,
  },
  ({ dir, as, replace, project, server }) =>
    withDirectory(dir, (dir) =>
      Effect.flatMap(
        unfinishedWhenInterrupted(
          pullProject({ dir, project, server, as: Option.getOrUndefined(as), replace }),
        ),
        (result) => printResult(result, pullText),
      ),
    ),
).pipe(
  Command.withShortDescription("Copy a server's project here"),
  Command.withDescription(
    "Copy a whole project from a rotta server into a local store, with its ids and history.",
  ),
  Command.withExamples([
    {
      command: "rotta pull acme/web https://rotta.example.com --dir ~/rotta-scratch",
      description: "Copy it into ~/rotta-scratch/projects/acme+web.db",
    },
  ]),
);

// ---------------------------------------------------------------------------
// For agents and harnesses: identify and mcp

const identifyCommand = Command.make(
  "identify",
  {
    harness: Flag.String("harness").pipe(
      Flag.withMetavar("<name>"),
      Flag.withDescription("The agent to resolve for, instead of detecting it"),
      Flag.optional,
    ),
    directory: Argument.String("directory").pipe(
      Argument.withDescription("The directory. Default: the current one"),
      Argument.optional,
    ),
  },
  // Always JSON: agents read it, and its fields are its documentation.
  ({ harness, directory }) =>
    Effect.flatMap(
      identify({ cwd: Option.getOrUndefined(directory), harness: Option.getOrUndefined(harness) }),
      (identity) =>
        Effect.sync(() => process.stdout.write(`${JSON.stringify(identity, null, 2)}\n`)),
    ),
).pipe(
  Command.withShortDescription("Show what a directory's sessions use"),
  Command.withDescription(
    "Print, as JSON, the server, project, agent and hooks a session in a directory uses, and how to fix what's missing.",
  ),
  Command.unlisted,
);

const mcpCommand = Command.make(
  "mcp",
  {
    harness: Flag.String("harness").pipe(
      Flag.withMetavar("<name>"),
      Flag.withDescription("The agent that starts it, instead of detecting it"),
      Flag.optional,
    ),
  },
  ({ harness }) => runRelay({ harness: Option.getOrUndefined(harness) }),
).pipe(
  Command.withShortDescription("Run the relay an agent starts"),
  Command.withDescription(
    "Run the rotta MCP server over stdio, as an agent starts it in each session's directory. It relays each call to the server and project that directory uses.",
  ),
  Command.unlisted,
);

// The SET UP commands come first, setup leading: they're what a person runs.
const rotta = Command.make("rotta").pipe(
  Command.withDescription("connect your coding agents to a rotta server"),
  Command.withSubcommands([
    {
      group: "SET UP",
      commands: [
        setupCommand,
        statusCommand,
        doctorCommand,
        loginCommand,
        logoutCommand,
        configCommand,
        uninstallCommand,
      ],
    },
    { group: "PROJECTS", commands: [pushCommand, pullCommand] },
    identifyCommand,
    mcpCommand,
  ]),
  Command.withGlobalFlags([jsonFlag]),
  Command.withExamples([
    {
      command: "rotta setup --url https://rotta.example.com",
      description: "Connect this machine's agents to a server",
    },
    {
      command: "rotta config set project acme --path ~/src/acme",
      description: "Use the project acme for every repo under ~/src/acme",
    },
    {
      command: "rotta pull acme/web https://rotta.example.com --dir ~/rotta-scratch",
      description: "Copy a server's project into a local store",
    },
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
  Effect.provide(layerFormatter),
  Effect.provide(layerBuiltIns),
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
