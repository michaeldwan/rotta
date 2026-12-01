import { NodeHttpServer } from "@effect/platform-node";
import { isLoopbackHost, layerApp } from "@things/server";
import { Data, Effect, Layer } from "effect";
import { HttpRouter } from "effect/http";
import { createServer } from "node:http";
import { layerBuiltDashboard } from "./dashboardAssets.ts";
import { liveServer, removeLockIfOwned, writeLock } from "./lock.ts";
import { layerPrimeText } from "./primeText.ts";
import { layerOwnerIdentity, layerStoreDirectory, paths } from "./StoreDirectory.ts";

/** A failure `serve` reports on stderr before exiting non-zero. */
export class ServeFailure extends Data.TaggedError("ServeFailure")<{ readonly message: string }> {}

/** The port `serve` binds when `THINGS_WEB_PORT` doesn't name one. */
export const defaultPort = 7719;

/** The fixed port `serve` binds: `THINGS_WEB_PORT` when it names a port, else `defaultPort`. */
export const resolvePort = (): number => {
  const value = process.env["THINGS_WEB_PORT"]?.trim();
  const port = value ? Number(value) : Number.NaN;
  return Number.isInteger(port) && port > 0 && port <= 65535 ? port : defaultPort;
};

const log = (message: string) =>
  Effect.sync(() => process.stderr.write(`things serve: ${message}\n`));

/**
 * Serves a store directory on 127.0.0.1 until SIGINT or SIGTERM. One server
 * per directory: while the directory's lock names a running server, a second
 * one reports it and fails. The port is fixed, because MCP clients have it in
 * their config: a port held by anything else fails too, naming the port.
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
    const server = HttpRouter.serve(
      layerApp({
        version: options.version,
        allowHost: isLoopbackHost,
      }),
      { disableLogger: true, disableListenLog: true },
    ).pipe(
      Layer.provide(NodeHttpServer.layer(createServer, { port, host: "127.0.0.1" })),
      Layer.provideMerge(
        Layer.mergeAll(
          layerStoreDirectory(dir, { warn: log }),
          layerOwnerIdentity(dir),
          layerPrimeText,
          layerBuiltDashboard,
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
    return yield* Effect.never;
  }).pipe(Effect.scoped);
