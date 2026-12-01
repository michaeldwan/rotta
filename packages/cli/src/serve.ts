import { NodeHttpServer } from "@effect/platform-node";
import {
  type AuthMiddleware,
  Identity,
  isLoopbackHost,
  layerApp,
  layerSummaryWorker,
} from "@things/server";
import { Data, Duration, Effect, Layer, Schedule } from "effect";
import { HttpRouter, HttpServer } from "effect/http";
import { formatHost } from "effect/net/NetAddress";
import { mkdir } from "node:fs/promises";
import { createServer } from "node:http";
import { resolve } from "node:path";
import { failures, makeBackupMonitor } from "./backupStatus.ts";
import { layerBuiltDashboard } from "./dashboardAssets.ts";
import { publishLock, reserveLock, serverOrigin } from "./lock.ts";
import { layerPrimeText } from "./primeText.ts";
import { isLiveStore, layerStoreDirectory, paths, readConfig } from "./StoreDirectory.ts";
import { layerSummaryCommand } from "./summaryCommand.ts";
import { version } from "./version.ts";

/** A failure to start the Node host. */
export class ServeFailure extends Data.TaggedError("ServeFailure")<{
  readonly message: string;
  readonly code?: "EADDRINUSE";
}> {}

/** The default port for the Node host and CLI. */
export const defaultPort = 7720;

/** The CLI's fixed port, from `THINGS_WEB_PORT` or `defaultPort`. */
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

export interface SqliteStore {
  readonly dir: string;
}

/** A store backed by a directory of SQLite databases and a config.json. */
export const sqlite = (dir: string): SqliteStore => ({ dir: resolve(dir) });

export interface ServeOptions {
  readonly store: SqliteStore;
  readonly auth: AuthMiddleware;
  /** Defaults to 7720. Pass 0 for an ephemeral port. */
  readonly port?: number;
  /** Defaults to 127.0.0.1. */
  readonly host?: string;
  /** Accepted HTTP hostnames (any port) or authorities (exact port). Required off loopback. */
  readonly allowedHosts?: ReadonlyArray<string>;
}

/**
 * Serves a SQLite store until the effect is interrupted. Startup validates
 * the store and takes any due periodic backups. It uses config.json for
 * models, hooks and the summary command, and auth for each request's user.
 */
export const serve = (options: ServeOptions): Effect.Effect<never, ServeFailure> =>
  Effect.gen(function* () {
    const { dir, lock, summaryCommand } = paths(options.store.dir);
    const host = options.host ?? "127.0.0.1";
    const port = options.port ?? defaultPort;
    const allowedHosts = new Set(options.allowedHosts?.map((value) => value.trim().toLowerCase()));
    allowedHosts.delete("");
    if (host.trim() === "") {
      return yield* new ServeFailure({ message: "host must name an address or interface" });
    }
    if (allowedHosts.size === 0 && !isLoopbackHost(host)) {
      return yield* new ServeFailure({
        message: "listening off loopback requires host and allowedHosts",
      });
    }
    if (!Number.isInteger(port) || port < 0 || port > 65535) {
      return yield* new ServeFailure({ message: `invalid port ${port}` });
    }

    yield* Effect.tryPromise({
      try: () => mkdir(dir, { recursive: true }),
      catch: (cause) => new ServeFailure({ message: `create ${dir}: ${String(cause)}` }),
    });
    const reservation = yield* reserveLock(lock).pipe(asServeFailure);
    if (!reservation.acquired) {
      const { running } = reservation;
      const address =
        running?.port === undefined
          ? ""
          : ` at ${serverOrigin(running.host ?? "127.0.0.1", running.port)}`;
      return yield* new ServeFailure({
        message: `a server already serves ${dir}${address}${running === undefined ? "" : ` (pid ${running.pid})`}`,
      });
    }

    const command = (yield* readConfig(dir).pipe(asServeFailure)).summaries?.command;
    const allowHost =
      allowedHosts.size === 0
        ? isLoopbackHost
        : (value: string) => {
            const authority = value.toLowerCase();
            return allowedHosts.has(authority) || allowedHosts.has(authority.replace(/:\d+$/, ""));
          };

    // Routing can wrap an Effect request again, but preserves its native source.
    // Only the shared middleware writes this map, once for each accepted request.
    const users = new WeakMap<object, string>();
    const monitor = makeBackupMonitor(dir);
    const summaries =
      command === undefined
        ? Layer.empty
        : layerSummaryWorker().pipe(Layer.provide(layerSummaryCommand(command, summaryCommand)));
    const app = layerApp({
      version,
      allowHost,
      afterGuards: (request) =>
        Effect.map(
          options.auth.authenticate(
            { method: request.method, url: request.url, headers: request.headers },
            undefined,
          ),
          (result) => {
            if ("response" in result) return result.response;
            users.set(request.source, result.user);
            return undefined;
          },
        ),
      store: { path: dir, live: isLiveStore(dir) },
    }).pipe(
      Layer.provideMerge(summaries),
      Layer.provideMerge(
        Layer.mergeAll(
          layerStoreDirectory(dir, { warn: log }),
          Layer.succeed(Identity)({
            user: (request) => Effect.sync(() => users.get(request.source)),
          }),
          layerPrimeText,
          layerBuiltDashboard,
          monitor.layer,
        ),
      ),
    );
    const handler = yield* HttpRouter.toHttpEffect(app).pipe(asServeFailure);
    const failed = yield* backUp(monitor).pipe(asServeFailure);
    if (failed !== undefined) return yield* new ServeFailure({ message: failed });

    const http = yield* Layer.build(NodeHttpServer.layer(createServer, { port, host })).pipe(
      Effect.catchTag("ServeError", (error) => {
        const code = (error.cause as NodeJS.ErrnoException | undefined)?.code;
        return Effect.fail(
          code === "EADDRINUSE"
            ? new ServeFailure({ code, message: `port ${port} is held by another process` })
            : new ServeFailure({ message: `listen on ${host}:${port}: ${String(error.cause)}` }),
        );
      }),
    );
    const { address } = yield* Effect.provide(HttpServer.HttpServer, http);
    if (address._tag === "UnixPathAddress") {
      return yield* new ServeFailure({ message: "expected a TCP listener" });
    }
    const boundHost = formatHost(address);
    const loopback = isLoopbackHost(boundHost);
    if (!loopback && allowedHosts.size === 0) {
      return yield* new ServeFailure({
        message: "listening off loopback requires host and allowedHosts",
      });
    }
    const url = serverOrigin(boundHost, address.port);
    if (!loopback && options.auth.allowsAnonymous) {
      yield* log(
        `WARNING: no authentication on ${url}. Anyone who can reach this address can read, change and delete everything in ${dir}.`,
      );
    }
    yield* HttpServer.serveEffect(handler).pipe(Effect.provide(http));
    yield* backUp(monitor).pipe(
      Effect.flatMap((message) => (message === undefined ? Effect.void : log(message))),
      Effect.catch((error) => log(error.message)),
      Effect.delay(backupCheckInterval),
      Effect.repeat(Schedule.forever),
      Effect.forkScoped,
    );

    yield* publishLock(lock, {
      port: address.port,
      ...(boundHost === "127.0.0.1" ? {} : { host: boundHost }),
    }).pipe(asServeFailure);
    yield* log(`listening on ${url}, serving ${dir}`);
    yield* log(`dashboard at ${url}/`);
    yield* log(`MCP at ${url}/mcp, for the project its X-Things-Project header names`);
    if (command !== undefined) yield* log(`generating summaries with ${command.join(" ")}`);
    return yield* Effect.never;
  }).pipe(Effect.scoped);

const asServeFailure = <A, E extends { readonly message: string }, R>(
  effect: Effect.Effect<A, E, R>,
) => Effect.mapError(effect, (error) => new ServeFailure({ message: error.message }));
