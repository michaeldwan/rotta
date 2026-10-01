#!/usr/bin/env node
// The `things` CLI: the Node host for the things server.
import { NodeRuntime, NodeServices } from "@effect/platform-node";
import { Cause, Effect, Exit, Option, Predicate } from "effect";
import { Argument, Command, Flag } from "effect/cli";
import { readFileSync } from "node:fs";
import { importProject } from "./importer.ts";
import { init } from "./init.ts";
import { packageJsonUrl } from "./resources.ts";
import { serve } from "./serve.ts";
import { resolveDirectory } from "./StoreDirectory.ts";
import { createBackups, listBackups, pruneBackups } from "./storeBackups.ts";

const { version } = JSON.parse(readFileSync(packageJsonUrl, "utf8")) as {
  readonly version: string;
};

const dirFlag = Flag.String("dir").pipe(
  Flag.withDescription(
    "The store directory: config.json, projects/<project>.db and backups/<project>/. Required when this CLI runs from a source checkout.",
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

const serveCommand = Command.make("serve", { dir: dirFlag }, ({ dir }) =>
  withDirectory(dir, (dir) => serve({ dir, version })),
).pipe(
  Command.withDescription(
    "Serve the store's projects on 127.0.0.1, port THINGS_WEB_PORT or 7720, until SIGINT or SIGTERM: MCP at /{owner}/{project}/mcp, the dashboard at /{owner}/{project}/ (built by mise run web-build) and the project list at /. Takes each project's periodic backup every 2h, checking at start and every 10 minutes.",
  ),
);

const initCommand = Command.make(
  "init",
  {
    dir: dirFlag,
    project: Argument.String("project").pipe(
      Argument.withDescription("The project: letters, digits, '.', '_' and '-'."),
    ),
  },
  ({ dir, project }) =>
    withDirectory(dir, (dir) =>
      Effect.flatMap(init({ dir, project, cwd: process.cwd() }), (result) => printLines([result])),
    ),
).pipe(
  Command.withDescription(
    "Create the project's database if missing, and point the current repo's .mcp.json (Claude Code) and .pi/mcp.json (pi) at its MCP URL, http://127.0.0.1:<THINGS_WEB_PORT or 7720>/<owner>/<project>/mcp. Prints one JSON object.",
  ),
);

const projectArgument = Argument.String("project").pipe(
  Argument.withDescription("Only this project. Omit for every project."),
  Argument.optional,
);

const backupCreate = Command.make(
  "create",
  { dir: dirFlag, project: projectArgument },
  ({ dir, project }) =>
    withDirectory(dir, (dir) =>
      Effect.flatMap(
        Effect.suspend(() => createBackups(dir, Option.getOrUndefined(project), Date.now())),
        printLines,
      ),
    ),
).pipe(
  Command.withDescription(
    "Snapshot a project's database into backups/<project>/, then apply retention. Prints one JSON line per backup: project, path, reason, created_at, size.",
  ),
);

const backupList = Command.make(
  "list",
  { dir: dirFlag, project: projectArgument },
  ({ dir, project }) =>
    withDirectory(dir, (dir) =>
      Effect.flatMap(listBackups(dir, Option.getOrUndefined(project)), printLines),
    ),
).pipe(
  Command.withDescription(
    "List a project's backups, newest first, one JSON line each. Opens no database.",
  ),
);

const backupPrune = Command.make(
  "prune",
  { dir: dirFlag, project: projectArgument },
  ({ dir, project }) =>
    withDirectory(dir, (dir) =>
      Effect.flatMap(
        Effect.suspend(() => pruneBackups(dir, Option.getOrUndefined(project), Date.now())),
        printLines,
      ),
    ),
).pipe(
  Command.withDescription(
    "Apply retention: keep every backup from the last 24h, then the newest per UTC day until 3 days old; delete the rest. Prints one JSON line per deleted backup.",
  ),
);

const backupCommand = Command.make("backup").pipe(
  Command.withDescription(
    "Create, list and prune project backups. serve also takes one per project every 2h.",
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
        "The project to add to: letters, digits, '.', '_' and '-'. Created if missing.",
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

const things = Command.make("things").pipe(
  Command.withSubcommands([serveCommand, initCommand, backupCommand, importCommand]),
);

// A failure the CLI expects (a refused store, a held port) prints its message;
// anything else prints its whole cause.
const report = (cause: Cause.Cause<unknown>) => {
  const error = Cause.squash(cause);
  const expected =
    Predicate.isTagged(error, "ServeFailure") ||
    Predicate.isTagged(error, "StoreError") ||
    Predicate.isTagged(error, "BackupError") ||
    Predicate.isTagged(error, "ImportError");
  process.stderr.write(
    `things: ${expected ? (error as unknown as Error).message : Cause.pretty(cause)}\n`,
  );
};

Command.run(things, { version }).pipe(
  Effect.provide(NodeServices.layer),
  NodeRuntime.runMain({
    disableErrorReporting: true,
    // SIGINT and SIGTERM interrupt the server; that's a clean stop, not a failure.
    teardown: (exit, onExit) => {
      if (Exit.isSuccess(exit) || Cause.hasInterruptsOnly(exit.cause)) return onExit(0);
      // The CLI module renders its own parse errors and help.
      if (!Predicate.isTagged(Cause.squash(exit.cause), "ShowHelp")) report(exit.cause);
      onExit(1);
    },
  }),
);
