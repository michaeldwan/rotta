#!/usr/bin/env node
// The `rotta` CLI: copies whole projects between local SQLite files and a
// rotta Worker with push and pull.
import { NodeRuntime, NodeServices } from "@effect/platform-node";
import { Cause, Effect, Exit, Option, Predicate } from "effect";
import { Argument, CliOutput, Command, Flag } from "effect/cli";
import { resolveDirectory } from "./StoreDirectory.ts";
import { pullProject, pushProject } from "./transfer.ts";
import { version } from "./version.ts";

const dirFlag = Flag.String("dir").pipe(
  Flag.withDescription(
    "The store directory: config.json, directory.db, projects/<project>.db and backups/<project>/, a '/' in the project name written as '+'. Required, except from a checkout (bin/rotta-dev), where it defaults to the checkout's storage/dev.",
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

const serverArgument = Argument.String("server").pipe(
  Argument.withDescription(
    "The hosted server's URL, such as https://rotta.example.com; only its origin is used. https, or http on loopback for a Worker under cf dev.",
  ),
);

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

const rotta = Command.make("rotta").pipe(Command.withSubcommands([pushCommand, pullCommand]));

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
    Predicate.isTagged(error, "AliasNotFoundError");
  process.stderr.write(
    `rotta: ${expected ? (error as unknown as Error).message : Cause.pretty(cause)}\n`,
  );
};

Command.run(rotta, { version }).pipe(
  // `rotta --version` prints `rotta <version>`, without the default's `v`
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
    // Interrupting a push or pull is a failure (`interruptedExit`).
    teardown: (exit, onExit) => {
      if (Exit.isSuccess(exit)) return onExit(0);
      if (Cause.hasInterruptsOnly(exit.cause)) return onExit(interruptedExit);
      // The CLI module renders its own parse errors and help.
      if (!Predicate.isTagged(Cause.squash(exit.cause), "ShowHelp")) report(exit.cause);
      onExit(1);
    },
  }),
);
