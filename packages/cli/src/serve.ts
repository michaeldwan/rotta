import { NodeHttpServer } from "@effect/platform-node";
import { isLoopbackHost, layerApp, layerSummaryWorker } from "@things/server";
import { Data, Duration, Effect, Layer, Schedule } from "effect";
import { HttpRouter } from "effect/http";
import { createServer } from "node:http";
import { layerBuiltDashboard } from "./dashboardAssets.ts";
import { liveServer, removeLockIfOwned, writeLock } from "./lock.ts";
import { layerPrimeText } from "./primeText.ts";
import {
  isLiveStore,
  layerOwnerIdentity,
  layerStoreDirectory,
  paths,
  readConfig,
} from "./StoreDirectory.ts";
import { layerSummaryCommand } from "./summaryCommand.ts";
import { failures, makeBackupMonitor } from "./backupStatus.ts";

/** A failure `serve` reports on stderr before exiting non-zero. */
export class ServeFailure extends Data.TaggedError("ServeFailure")<{ readonly message: string }> {}

/** The port `serve` binds when `THINGS_WEB_PORT` doesn't name one. */
export const defaultPort = 7720;

/** The fixed port `serve` binds: `THINGS_WEB_PORT` when it names a port, else `defaultPort`. */
export const resolvePort = (): number => {
  const value = process.env["THINGS_WEB_PORT"]?.trim();
  const port = value ? Number(value) : Number.NaN;
  return Number.isInteger(port) && port > 0 && port <= 65535 ? port : defaultPort;
};

const log = (message: string) =>
  Effect.sync(() => process.stderr.write(`things serve: ${message}\n`));

/** How often a running server checks whether a project's periodic backup is due. */
export const backupCheckInterval = Duration.minutes(10);

/**
 * Takes the periodic backups that are due, logging each one taken, and returns
 * the failures' messages, if any.
 */
const backUp = (monitor: ReturnType<typeof makeBackupMonitor>) =>
  Effect.flatMap(
    Effect.suspend(() => monitor.check(Date.now())),
    (results) =>
      Effect.as(
        Effect.forEach(results, (result) =>
          "created" in result && result.created !== undefined
            ? log(
                `backed up ${"project" in result ? result.project : "directory.db"} to ${result.created.path}`,
              )
            : Effect.void,
        ),
        failures(results),
      ),
  );

/**
 * Serves a store directory on 127.0.0.1 until SIGINT or SIGTERM. One server
 * per directory: while the directory's lock names a running server, a second
 * one reports it and fails. The port is fixed, because MCP clients have it in
 * their config: a port held by anything else fails too, naming the port.
 *
 * When it starts, and every `backupCheckInterval` after, it backs up each
 * project, and the directory, whose newest periodic backup is more than two
 * hours old, then applies retention. A failure at start stops it; a failure
 * while it runs is logged and tried again at the next check, so the server
 * keeps serving, and is reported at `/_/status` (backupStatus.ts), where
 * the dashboard shows it.
 *
 * With `summaries.command` in `config.json` when it starts, it runs the
 * summary worker (@things/server's summaries.ts) with that command; without
 * one, no summaries are generated. A change to the command takes a restart.
 */
export const serve = (options: { readonly dir: string; readonly version: string }) =>
  Effect.gen(function* () {
    const { dir, lock, summaryCommand } = paths(options.dir);
    const running = yield* liveServer(lock);
    if (running !== undefined) {
      return yield* new ServeFailure({
        message: `a server already serves ${dir} at http://127.0.0.1:${running.port} (pid ${running.pid})`,
      });
    }
    const port = resolvePort();
    const monitor = makeBackupMonitor(dir);
    const command = (yield* readConfig(dir).pipe(
      Effect.mapError((error) => new ServeFailure({ message: error.message })),
    )).summaries?.command;
    const summaries =
      command === undefined
        ? Layer.empty
        : layerSummaryWorker().pipe(Layer.provide(layerSummaryCommand(command, summaryCommand)));
    const server = HttpRouter.serve(
      layerApp({
        version: options.version,
        allowHost: isLoopbackHost,
        store: { path: dir, live: isLiveStore(dir) },
      }),
      { disableLogger: true, disableListenLog: true },
    ).pipe(
      Layer.provide(NodeHttpServer.layer(createServer, { port, host: "127.0.0.1" })),
      Layer.provideMerge(summaries),
      Layer.provideMerge(
        Layer.mergeAll(
          layerStoreDirectory(dir, { warn: log }),
          layerOwnerIdentity(dir),
          layerPrimeText,
          layerBuiltDashboard,
          monitor.layer,
        ),
      ),
    );
    yield* Layer.build(server).pipe(
      Effect.catchTag("ServeError", (error) => {
        const code = (error.cause as NodeJS.ErrnoException | undefined)?.code;
        return Effect.fail(
          new ServeFailure({
            message:
              code === "EADDRINUSE"
                ? `port ${port} is held by another process; stop it or set THINGS_WEB_PORT to a free port`
                : `listen on 127.0.0.1:${port}: ${String(error.cause)}`,
          }),
        );
      }),
      Effect.catchTag("StoreError", (error) =>
        Effect.fail(new ServeFailure({ message: error.message })),
      ),
    );

    const failed = yield* backUp(monitor).pipe(
      Effect.mapError((error) => new ServeFailure({ message: error.message })),
    );
    if (failed !== undefined) return yield* new ServeFailure({ message: failed });
    yield* backUp(monitor).pipe(
      Effect.flatMap((message) => (message === undefined ? Effect.void : log(message))),
      Effect.catch((error) => log(error.message)),
      Effect.delay(backupCheckInterval),
      Effect.repeat(Schedule.forever),
      Effect.forkScoped,
    );

    // Writing the lock can't be interrupted, so a SIGTERM while it's written
    // still finds its removal registered.
    yield* Effect.acquireRelease(writeLock(lock, { pid: process.pid, port }), () =>
      removeLockIfOwned(lock),
    ).pipe(
      // The server still serves without its lock; it only loses the check
      // that keeps a second one off this directory.
      Effect.catch((error) => log(`lockfile: ${error.message}`)),
    );

    const url = `http://127.0.0.1:${port}`;
    yield* log(`listening on ${url}, serving ${dir}`);
    yield* log(`dashboard at ${url}/`);
    yield* log(`MCP at ${url}/mcp, for the project its X-Things-Project header names`);
    if (command !== undefined) yield* log(`generating summaries with ${command.join(" ")}`);
    return yield* Effect.never;
  }).pipe(Effect.scoped);
