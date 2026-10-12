#!/usr/bin/env node
// The `things` CLI: the Node host for the things server.
import { NodeRuntime, NodeServices } from "@effect/platform-node";
import { Directory } from "@things/core";
import { Cause, Effect, Exit, Option, Predicate } from "effect";
import { Argument, CliOutput, Command, Flag } from "effect/cli";
import type { SqlClient } from "effect/sql/SqlClient";
import { dashboardUrl, openUrl } from "./dash.ts";
import { importProject } from "./importer.ts";
import { serve } from "./serve.ts";
import { currentHost, installService, uninstallService } from "./service.ts";
import { openDirectory, resolveDirectory, resolveProjectName } from "./StoreDirectory.ts";
import { createBackups, listBackups, pruneBackups } from "./storeBackups.ts";
import { pullProject, pushProject } from "./transfer.ts";
import { version } from "./version.ts";

const dirFlag = Flag.String("dir").pipe(
  Flag.withDescription(
    "The store directory: config.json, directory.db, projects/<project>.db and backups/<project>/, a '/' in the project name written as '+'. Defaults to THINGS_DIR, or ~/.config/things; for a development build or a run from source, to the build checkout's storage/dev.",
  ),
  Flag.optional,
);

/** Prints each value as one line of JSON on stdout. */
const printLines = (values: ReadonlyArray<unknown>) =>
  Effect.sync(() => {
    for (const value of values) process.stdout.write(`${JSON.stringify(value)}\n`);
  });

const withDirectory = <A, E, R>(
  dir: Option.Option<string>,
  run: (dir: string) => Effect.Effect<A, E, R>,
) => Effect.flatMap(resolveDirectory(Option.getOrUndefined(dir)), run);

/** An optional project argument, resolved to its project's name (`resolveProjectName`). */
const resolveArgument = (dir: string, project: Option.Option<string>) =>
  Option.match(project, {
    onNone: () => Effect.succeed(undefined),
    onSome: (name) => resolveProjectName(dir, name),
  });

/** Runs a directory operation on the store's `directory.db` and prints its result as a JSON line. */
const runOnDirectory = <A, E>(
  dir: Option.Option<string>,
  operation: Effect.Effect<A, E, SqlClient>,
) =>
  withDirectory(dir, (dir) =>
    Effect.scoped(Effect.flatMap(openDirectory(dir), (directory) => directory(operation))).pipe(
      Effect.flatMap((result) => printLines([result])),
    ),
  );

const serveCommand = Command.make("serve", { dir: dirFlag }, ({ dir }) =>
  withDirectory(dir, (dir) => serve({ dir, version })),
).pipe(
  Command.withDescription(
    "Serve the store's projects on 127.0.0.1, port THINGS_WEB_PORT or 7720, until SIGINT or SIGTERM: MCP at /mcp for the project the X-Things-Project header names (a project's first write creates it), the dashboard at /<project>/ (built by mise run web-build) and the project list at /. Keeps the store's projects and owner registered in directory.db. Takes each project's and directory.db's periodic backup every 2h, checking at start and every 10 minutes.",
  ),
);

const dashCommand = Command.make(
  "dash",
  {
    dir: dirFlag,
    print: Flag.Boolean("print").pipe(
      Flag.withDescription("Print the URL without opening it."),
      Flag.withDefault(false),
    ),
    project: Argument.String("project").pipe(
      Argument.withDescription(
        "The project, or one of its aliases. Defaults to THINGS_PROJECT; without either, the project list.",
      ),
      Argument.optional,
    ),
  },
  ({ dir, print, project }) =>
    withDirectory(dir, (dir) =>
      Effect.gen(function* () {
        const name =
          Option.getOrUndefined(project)?.trim() ||
          process.env["THINGS_PROJECT"]?.trim() ||
          undefined;
        const url = yield* dashboardUrl(dir, name);
        yield* Effect.sync(() => process.stdout.write(`${url}\n`));
        if (!print) yield* openUrl(url);
      }),
    ),
).pipe(
  Command.withDescription(
    "Open a project's dashboard on the server running on the store, found through its server.lock. Prints the URL. Fails when no server is running or the project has no database yet.",
  ),
);

const projectArgument = Argument.String("project").pipe(
  Argument.withDescription(
    "Only this project, by its name or one of its aliases. Omit for every project.",
  ),
  Argument.optional,
);

const backupCreate = Command.make(
  "create",
  { dir: dirFlag, project: projectArgument },
  ({ dir, project }) =>
    withDirectory(dir, (dir) =>
      Effect.flatMap(
        Effect.flatMap(resolveArgument(dir, project), (project) =>
          Effect.suspend(() => createBackups(dir, project, Date.now())),
        ),
        printLines,
      ),
    ),
).pipe(
  Command.withDescription(
    "Snapshot a project's database into backups/<project>/, or with no project every project's and directory.db into backups/@directory/, then apply retention. Prints one JSON line per backup: project (directory: true for directory.db's), path, reason, created_at, size.",
  ),
);

const backupList = Command.make(
  "list",
  { dir: dirFlag, project: projectArgument },
  ({ dir, project }) =>
    withDirectory(dir, (dir) =>
      Effect.flatMap(
        Effect.flatMap(resolveArgument(dir, project), (project) => listBackups(dir, project)),
        printLines,
      ),
    ),
).pipe(
  Command.withDescription(
    "List a project's backups, or with no project every project's and directory.db's, newest first, one JSON line each. Opens no database but directory.db, and that only to look up an alias.",
  ),
);

const backupPrune = Command.make(
  "prune",
  { dir: dirFlag, project: projectArgument },
  ({ dir, project }) =>
    withDirectory(dir, (dir) =>
      Effect.flatMap(
        Effect.flatMap(resolveArgument(dir, project), (project) =>
          Effect.suspend(() => pruneBackups(dir, project, Date.now())),
        ),
        printLines,
      ),
    ),
).pipe(
  Command.withDescription(
    "Apply retention: keep every backup from the last 24h, then the newest per UTC day until 3 days old; delete the rest. A prepull backup, which things pull --replace takes of the rows it replaces, is never deleted: remove it by hand once it isn't needed. Prints one JSON line per deleted backup.",
  ),
);

const backupCommand = Command.make("backup").pipe(
  Command.withDescription(
    "Create, list and prune backups of projects and directory.db. serve also takes one of each every 2h.",
  ),
  Command.withSubcommands([backupCreate, backupList, backupPrune]),
);

const importCommand = Command.make(
  "import",
  {
    dir: dirFlag,
    scopes: Flag.String("scope").pipe(
      Flag.withDescription(
        "A Go scope whose things the project takes, such as git:github.com/<owner>/<repo>. Repeat for several.",
      ),
      Flag.atLeast(1),
    ),
    project: Argument.String("project").pipe(
      Argument.withDescription(
        "The project to add to, or one of its aliases: one or more '/'-separated segments of letters, digits, '.', '_' and '-'. Created if missing.",
      ),
    ),
    snapshot: Argument.String("backup").pipe(
      Argument.withDescription(
        "A Go store backup (things backup, or a file in ~/.config/things/backups/). Never the live things.db.",
      ),
    ),
  },
  ({ dir, scopes, project, snapshot }) =>
    withDirectory(dir, (dir) =>
      Effect.flatMap(importProject({ dir, project, scopes, snapshot }), (result) =>
        printLines([
          result.project,
          ...result.skipped.map((thing) => ({ skipped: thing })),
          ...result.skippedProperties.map((property) => ({ skipped_property: property })),
          ...result.dropped.map((edge) => ({ dropped_edge: edge })),
          { rewritten_ids: result.rewrittenIds },
          ...result.idsLeftAlone.map((id) => ({ id_left_alone: id })),
          ...result.cycles.map((cycle) => ({ child_of_cycle: cycle })),
        ]),
      ),
    ),
).pipe(
  Command.withDescription(
    "Add one project's things from a Go store backup to the project's database, creating the project if missing. Takes the live things carrying any of the scopes, and the live things with no scope under them through child_of. Writes in one transaction, so a failure leaves the project as it was, and can run while serve has the project open. Thing ids continue the project's counter, and each thing keeps its old id as its thing_oid property, which still resolves it. A thing whose old id the project already holds is skipped, so rerunning an import adds only what's new. An edge whose other end isn't in the project after the import is dropped. In titles, bodies, comments and goal text, a whole-word old id, or a prefix of 8 or more characters that matches one thing, becomes #N when that thing is in the project; any other stays as written. Prints one JSON line for the project with its counts, then one per thing skipped, one per Go property named thing_oid left out, one per edge dropped, one with the old ids the prose had rewritten, one per old id or prefix left as written, and one per child_of cycle in the backup that takes in an added thing, which is imported as it is.",
  ),
);

const serverArgument = Argument.String("server").pipe(
  Argument.withDescription(
    "The hosted server's URL, such as https://things.example.com; only its origin is used. https, or http on loopback for a Worker under cf dev.",
  ),
);

/**
 * A push or pull that SIGINT or SIGTERM interrupts didn't finish, so the
 * process exits non-zero, where an interrupted `serve` stops cleanly.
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
        "Send this backup file instead of a fresh backup of <project>, which then names the hosted project unless --as does. A live database is refused: one in WAL mode, as a database in a store's projects/ is once a server or a command has opened it.",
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
    "Copy a whole project from this store to a hosted things, creating the hosted project if missing. Every row moves as it is, ids kept: things, edges, comments, goals, history, claims, summaries and the id counter. Nothing is merged, and aliases stay behind. The hosted project takes the local project's own name, whichever alias or case names it here, unless --as names it. Sends a fresh backup of the project, taken into backups/<project>/ as backup create takes one, retention included, so it can run while serve does. A hosted project that already has things is refused, unchanged, unless --replace: that downloads its rows into backups/@hosted/<hosted project>/ first, by the hosted project's own name, then replaces them only if they haven't changed since. Pushing that file with --snapshot and --replace puts them back. Nothing prunes it: it stays until you delete it. Refused too when the two ends have run different migrations; the message says which is behind. A server that isn't on loopback signs you in through the browser on every run, and no token is kept. A request the server doesn't answer within 10 minutes is given up on. Prints one JSON line: project, the hosted project by its own name; server; from, the local project (not with --snapshot); snapshot, the file sent; rows, the count per table; and saved, the file holding the rows a replace replaced.",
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
    "Copy a whole project from a hosted things into this store, creating and registering the local project if missing. Every row moves as it is, ids kept, and nothing is merged; aliases stay behind. The local project takes the hosted project's own name, whichever alias or case names it on the server, unless --as names it; either way a name or alias this store already has, in any case, is that project. A local project that already has things is refused, unchanged, unless --replace: that backs it up first into the local project's backups/<project>/, then replaces its rows in one transaction only if they haven't changed since the backup. Retention never deletes that prepull backup: it stays until you delete it. Can run while serve has the project open; the server reads the new rows from then on. Refused too when the hosted project doesn't exist, and when the two ends have run different migrations; the message says which is behind. A server that isn't on loopback signs you in through the browser on every run, and no token is kept. A request the server doesn't answer within 10 minutes is given up on. Prints one JSON line: project, the local project by its own name; server; from, the hosted project by its own name; database; created; rows, the count per table; and saved, the backup holding the rows a replace replaced.",
  ),
);

const aliasCommand = Command.make(
  "alias",
  {
    dir: dirFlag,
    project: Argument.String("project").pipe(
      Argument.withDescription("The project, by its name or one of its aliases."),
    ),
    alias: Argument.String("alias").pipe(
      Argument.withDescription(
        "The new name: one or more '/'-separated segments of letters, digits, '.', '_' and '-'.",
      ),
    ),
  },
  ({ dir, project, alias }) => runOnDirectory(dir, Directory.addAlias(project, alias)),
).pipe(
  Command.withDescription(
    "Give a project another name it answers to wherever a project is named: the X-Things-Project header, dashboard paths and the CLI's project arguments. Project names and aliases share one namespace, so an alias taken by a project's name or another alias, ignoring case, is refused. Writes directory.db, so it can run while serve does. Prints one JSON line: project, by its own name, and alias.",
  ),
);

const unaliasCommand = Command.make(
  "unalias",
  {
    dir: dirFlag,
    alias: Argument.String("alias").pipe(Argument.withDescription("The alias to remove.")),
  },
  ({ dir, alias }) => runOnDirectory(dir, Directory.removeAlias(alias)),
).pipe(
  Command.withDescription(
    "Remove an alias, so the name no longer answers for its project and is free to use again. Can run while serve does. Prints one JSON line: the project it was for, and alias.",
  ),
);

const serviceInstall = Command.make(
  "install",
  {
    dir: Flag.String("dir").pipe(
      Flag.withDescription(
        "The store directory the service serves. Defaults to THINGS_DIR, or ~/.config/things.",
      ),
      Flag.optional,
    ),
  },
  ({ dir }) => Effect.suspend(() => installService(currentHost(), Option.getOrUndefined(dir))),
).pipe(
  Command.withDescription(
    "Write ~/Library/LaunchAgents/dev.things.serve.plist and load it, so launchd starts things serve at login and restarts it whenever it exits, logging to ~/Library/Logs/things-serve.log. The agent runs this things executable. It runs on the store directory and port this shell's things serve would use (THINGS_WEB_PORT, or 7720), recording them only when they differ from the defaults. Boots out an agent already loaded under the label, a hand-written one included, before loading the new one. macOS only; refuses from source.",
  ),
);

const serviceUninstall = Command.make("uninstall", {}, () =>
  Effect.suspend(() => uninstallService(currentHost())),
).pipe(
  Command.withDescription(
    "Boot dev.things.serve out of launchd if it's loaded, stopping its server, and remove ~/Library/LaunchAgents/dev.things.serve.plist. Leaves the store and the log alone. macOS only; refuses from source.",
  ),
);

const serviceCommand = Command.make("service").pipe(
  Command.withDescription(
    "Install or uninstall the macOS LaunchAgent dev.things.serve, which keeps things serve running.",
  ),
  Command.withSubcommands([serviceInstall, serviceUninstall]),
);

const things = Command.make("things").pipe(
  Command.withSubcommands([
    serveCommand,
    dashCommand,
    backupCommand,
    importCommand,
    pushCommand,
    pullCommand,
    aliasCommand,
    unaliasCommand,
    serviceCommand,
  ]),
);

// A failure the CLI expects (a refused store, a held port) prints its message;
// anything else prints its whole cause.
const report = (cause: Cause.Cause<unknown>) => {
  const error = Cause.squash(cause);
  const expected =
    Predicate.isTagged(error, "ServeFailure") ||
    Predicate.isTagged(error, "DashFailure") ||
    Predicate.isTagged(error, "StoreError") ||
    Predicate.isTagged(error, "BackupError") ||
    Predicate.isTagged(error, "DatabaseOpenError") ||
    Predicate.isTagged(error, "DatabaseTooNewError") ||
    Predicate.isTagged(error, "UnknownMigrationError") ||
    Predicate.isTagged(error, "SkippedMigrationError") ||
    Predicate.isTagged(error, "ImportError") ||
    Predicate.isTagged(error, "TransferError") ||
    Predicate.isTagged(error, "InvalidNameError") ||
    Predicate.isTagged(error, "NameTakenError") ||
    Predicate.isTagged(error, "ProjectNotFoundError") ||
    Predicate.isTagged(error, "AliasNotFoundError") ||
    Predicate.isTagged(error, "ServiceError");
  process.stderr.write(
    `things: ${expected ? (error as unknown as Error).message : Cause.pretty(cause)}\n`,
  );
};

Command.run(things, { version }).pipe(
  // `things --version` prints `things <version>`, without the default's `v`
  // before a version that may be `dev <commit> <time>`.
  Effect.provide(
    CliOutput.layer({
      ...CliOutput.defaultFormatter(),
      formatVersion: (name, version) => `${name} ${version}`,
    }),
  ),
  Effect.provide(NodeServices.layer),
  NodeRuntime.runMain({
    disableErrorReporting: true,
    // SIGINT and SIGTERM interrupt the server; that's a clean stop, not a
    // failure. Interrupting a push or pull is one (`interruptedExit`).
    teardown: (exit, onExit) => {
      if (Exit.isSuccess(exit)) return onExit(0);
      if (Cause.hasInterruptsOnly(exit.cause)) return onExit(interruptedExit);
      // The CLI module renders its own parse errors and help.
      if (!Predicate.isTagged(Cause.squash(exit.cause), "ShowHelp")) report(exit.cause);
      onExit(1);
    },
  }),
);
