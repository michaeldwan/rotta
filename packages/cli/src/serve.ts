import { NodeHttpServer } from "@effect/platform-node";
import { isLoopbackHost, layerApp, Store } from "@things/server";
import { Data, Duration, Effect, Layer, Schedule } from "effect";
import { HttpRouter } from "effect/http";
import { createServer } from "node:http";
import { layerDashboardAssets } from "./dashboardAssets.ts";
import { liveServer, removeLockIfOwned, writeLock } from "./lock.ts";
import { layerPrimeText } from "./primeText.ts";
import { isLiveStore, layerStoreDirectory, paths } from "./StoreDirectory.ts";
import { failures, makeBackupMonitor } from "./backupStatus.ts";

/** A failure `serve` reports on stderr before exiting non-zero. */
export class ServeFailure extends Data.TaggedError("ServeFailure")<{ readonly message: string }> {}

/** The fixed port `serve` binds: `THINGS_WEB_PORT` when it names a port, else 7720. */
export const resolvePort = (): number => {
  const value = process.env["THINGS_WEB_PORT"]?.trim();
  const port = value ? Number(value) : Number.NaN;
  return Number.isInteger(port) && port > 0 && port <= 65535 ? port : 7720;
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
            ? log(`backed up ${result.project} to ${result.created.path}`)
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
 * project whose newest periodic backup is more than two hours old, then
 * applies retention. A failure at start stops it, as a failed periodic backup
 * fails the Go CLI command that opens the database; a failure while it runs is
 * logged and tried again at the next check, so the server keeps serving, and
 * `/_/status` reports it (backupStatus.ts), where the dashboard shows it.
 */
export const serve = (options: { readonly dir: string; readonly version: string }) =>
  Effect.gen(function* () {
    const { dir, lock } = paths(options.dir);
    const running = yield* liveServer(lock);
    if (running !== undefined) {
      return yield* new ServeFailure({
        message: `a server already serves ${dir} at http://127.0.0.1:${running.port} (pid ${running.pid})`,
      });
    }
    const port = resolvePort();
    const monitor = makeBackupMonitor(dir);
    const server = HttpRouter.serve(
      layerApp({
        version: options.version,
        allowHost: isLoopbackHost,
        store: { path: dir, live: isLiveStore(dir) },
      }),
      { disableLogger: true, disableListenLog: true },
    ).pipe(
      Layer.provide(NodeHttpServer.layer(createServer, { port, host: "127.0.0.1" })),
      Layer.provideMerge(
        Layer.mergeAll(
          layerStoreDirectory(dir),
          layerPrimeText,
          layerDashboardAssets(),
          monitor.layer,
        ),
      ),
    );
    const context = yield* Layer.build(server).pipe(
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

    yield* writeLock(lock, { pid: process.pid, port }).pipe(
      Effect.andThen(Effect.addFinalizer(() => removeLockIfOwned(lock))),
      // The server still serves without its lock; it only loses the check
      // that keeps a second one off this directory.
      Effect.catch((error) => log(`lockfile: ${error.message}`)),
    );

    const store = yield* Effect.provideContext(Store, context);
    const url = `http://127.0.0.1:${port}`;
    yield* log(`listening on ${url}, serving ${dir}`);
    yield* log(`dashboard at ${url}/`);
    const projects = yield* store.projects.pipe(Effect.orElseSucceed(() => []));
    for (const project of projects) {
      yield* log(`MCP for ${store.owner}/${project} at ${url}/${store.owner}/${project}/mcp`);
    }
    return yield* Effect.never;
  }).pipe(Effect.scoped);
