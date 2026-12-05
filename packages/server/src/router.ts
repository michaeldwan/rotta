// The HTTP app: `/mcp`, serving the project the request's `X-Rotta-Project`
// header names, by its own name when the header names one of its aliases (a
// request naming none, or a project the server doesn't have, gets a server
// whose operation tools refuse the call and say how to choose a project),
// `/_/version`, `/_/status` (the version and the backups of each project and
// the directory), and the
// dashboard (dashboard.ts): `/` lists the projects, `/<project>/` is a
// project's dashboard and `/<project>/-/api` its API.
// Runtime-agnostic: a host serves it with Node's HTTP server or as a Workers
// fetch handler.
import {
  type BackupStatus,
  type Meta,
  type ProjectActivity,
  ServerStatus,
} from "@rotta/core/dashboard";
import { Cause, Duration, Effect, Layer, Option, RcMap } from "effect";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import { Backups } from "./Backups.ts";
import { addDashboard } from "./dashboard.ts";
import { errorResponse, refuseHost, refuseWrite } from "./guard.ts";
import { headerProject, isDashboardPageLoad } from "./project.ts";
import { Store } from "./Store.ts";
import { layerProjectServer, layerUnservedServer } from "./tools.ts";

export interface AppOptions {
  /** The server's version, reported by `/_/version` and in MCP `serverInfo`. */
  readonly version: string;
  /**
   * The `Host` values the server answers; any other is refused. Omit to answer
   * every host (a host with no fixed address to defend).
   */
  readonly allowHost?: ((host: string) => boolean) | undefined;
  /** Runs after the Host and write guards. A returned response ends the request. */
  readonly afterGuards?:
    | ((
        request: HttpServerRequest.HttpServerRequest,
      ) => Effect.Effect<HttpServerResponse.HttpServerResponse | undefined>)
    | undefined;
  /**
   * The store behind the server, as the dashboard reports it: its path, and
   * whether writes land in real data. Omitted, it reports live, the side a
   * warning about irreversible writes should err on.
   */
  readonly store?: { readonly path: string; readonly live: boolean } | undefined;
  /**
   * A project's data version, which the dashboard polls to see a change: any
   * write moves it. Omitted, it's `PRAGMA data_version` on a second
   * connection to the project's database (`Store.database`); a host with one
   * connection, which never sees that move for its own writes, counts it.
   */
  readonly dataVersion?: ((project: string) => Effect.Effect<number>) | undefined;
  /**
   * How the dashboard learns of a write, as `api/meta` reports it: `poll`
   * (the default) reads `api/version` on a timer; `socket` is for a host that
   * answers `api/changes` itself, pushing each new data version over a
   * WebSocket.
   */
  readonly changes?: Meta["changes"] | undefined;
  /**
   * A project's counts and last change, which `/_/projects` lists, or
   * `undefined` when it has no database. Omitted, they're read on the
   * project's shared connection (`Store.connection`); a host that serves the
   * list without the projects' databases reads them where they are.
   */
  readonly projectActivity?:
    | ((project: string) => Effect.Effect<ProjectActivity | undefined, unknown>)
    | undefined;
}

/**
 * The server's routes as a router layer. Each project's MCP server is built on
 * the first request naming the project and released once no request has used
 * it for five minutes, so a project nobody uses again doesn't hold one for the
 * life of the server. Claude Code keeps a stream open while connected, which
 * keeps its server, and pi carries on when its server is released between
 * calls. Only a project the directory has gets a server; `create_project` is
 * the only tool that adds one.
 */
export const layerApp = (options: AppOptions) =>
  Layer.mergeAll(
    HttpRouter.middleware(guards(options), { global: true }),
    Layer.effectDiscard(
      Effect.gen(function* () {
        const router = yield* HttpRouter.HttpRouter;
        const store = yield* Store;
        const servers = yield* RcMap.make({
          lookup: (project: string) => serverOf(layerProjectServer(project, options.version)),
          idleTimeToLive: Duration.minutes(5),
        });
        const unserved = yield* serverOf(layerUnservedServer(options.version));

        yield* router.add(
          "GET",
          "/_/version",
          HttpServerResponse.jsonUnsafe({ version: options.version }),
        );
        const backups = yield* Effect.serviceOption(Backups);
        const encodeStatus = HttpServerResponse.schemaJson(ServerStatus);
        yield* router.add(
          "GET",
          "/_/status",
          Option.match(backups, {
            onNone: () => Effect.succeed<ReadonlyArray<BackupStatus>>([]),
            onSome: (service) => service.status,
          }).pipe(
            Effect.flatMap((list) =>
              encodeStatus(
                { version: options.version, backups: list },
                { headers: { "cache-control": "no-store" } },
              ),
            ),
            Effect.catch((error) =>
              Effect.succeed(errorResponse(500, { error: error.message, code: "internal" })),
            ),
          ),
        );
        const dashboard = yield* addDashboard({
          store: options.store,
          dataVersion: options.dataVersion,
          changes: options.changes,
          projectActivity: options.projectActivity,
        });
        // The router matches `/mcp/` and `/MCP` here too, ignoring a trailing
        // slash and case; only `/mcp` itself is MCP, and the rest go to the
        // dashboard: `/mcp/` is the page of a project named `mcp`, as is a
        // browser's page load of `/mcp` (`isDashboardPageLoad`).
        yield* router.add("*", "/mcp", (request) =>
          Effect.gen(function* () {
            if (
              new URL(request.url, "http://x").pathname !== "/mcp" ||
              isDashboardPageLoad(request.method, request.headers["accept"])
            ) {
              return yield* dashboard(request);
            }
            const project = yield* headerProject(store, request);
            if (project === undefined) {
              return yield* unserved.pipe(
                Effect.provideService(HttpServerRequest.HttpServerRequest, request),
              );
            }
            // A project whose database won't open (one a newer build migrated,
            // say) answers with why, rather than an empty 500.
            const serve = yield* RcMap.get(servers, project).pipe(
              Effect.catchCause((cause) => {
                const error = Cause.squash(cause);
                return Effect.logError(`project ${project} failed to open`, cause).pipe(
                  Effect.andThen(
                    Effect.fail(
                      errorResponse(500, {
                        error: error instanceof Error ? error.message : String(error),
                        code: "internal",
                      }),
                    ),
                  ),
                );
              }),
            );
            return yield* serve.pipe(
              Effect.provideService(HttpServerRequest.HttpServerRequest, request),
            );
          }).pipe(Effect.catchIf(HttpServerResponse.isHttpServerResponse, Effect.succeed)),
        );
      }),
    ),
  );

/**
 * An MCP server's HTTP handler, built on a router of its own: with a fresh
 * memo map, since `toHttpEffect` forks the current one, which while the app is
 * built holds the app's router, and every server's route is `/mcp`.
 */
const serverOf = <A, E, R>(layer: Layer.Layer<A, E, R>) =>
  Effect.flatMap(Layer.makeMemoMap, (memoMap) =>
    HttpRouter.toHttpEffect(layer).pipe(Effect.provideService(Layer.CurrentMemoMap, memoMap)),
  );

const guards =
  ({ allowHost, afterGuards }: AppOptions) =>
  <E, R>(httpEffect: Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>) =>
    Effect.flatMap(HttpServerRequest.HttpServerRequest, (request) => {
      const refused =
        (allowHost === undefined ? undefined : refuseHost(request, allowHost)) ??
        refuseWrite(request);
      if (refused !== undefined) return Effect.succeed(refused);
      return afterGuards === undefined
        ? httpEffect
        : Effect.flatMap(afterGuards(request), (response) =>
            response === undefined ? httpEffect : Effect.succeed(response),
          );
    });
