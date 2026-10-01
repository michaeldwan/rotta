// The HTTP app: `/{owner}/{project}/mcp` for each project (an MCP request to
// a project with no database creates it), `/_/version`,
// `/_/status` (the version and each project's backups), and the dashboard
// (dashboard.ts): `/` lists the projects, `/{owner}/{project}/` is a project's
// dashboard and `/{owner}/{project}/api` its API.
// Runtime-agnostic: a host serves it with Node's HTTP server or as a Workers
// fetch handler.
import { type BackupStatus, ServerStatus } from "@things/core/dashboard";
import { Cause, Duration, Effect, Layer, Option, RcMap } from "effect";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import { Backups } from "./Backups.ts";
import { addDashboard } from "./dashboard.ts";
import { errorResponse, refuseHost, refuseWrite } from "./guard.ts";
import { routeProject } from "./project.ts";
import { Store } from "./Store.ts";
import { layerProjectServer } from "./tools.ts";

export interface AppOptions {
  /** The server's version, reported by `/_/version` and in MCP `serverInfo`. */
  readonly version: string;
  /**
   * The `Host` values the server answers; any other is refused. Omit to answer
   * every host (a host with no fixed address to defend).
   */
  readonly allowHost?: ((host: string) => boolean) | undefined;
  /**
   * The store behind the server, as the dashboard reports it: its path, and
   * whether writes land in real data. Omitted, it reports live, the side a
   * warning about irreversible writes should err on.
   */
  readonly store?: { readonly path: string; readonly live: boolean } | undefined;
}

/**
 * The server's routes as a router layer. Each project's MCP server is built on
 * the project's first request and kept until the server stops, so a project
 * created while it runs, by `things init` or by that first request, is served
 * without a restart.
 */
export const layerApp = (options: AppOptions) =>
  Layer.mergeAll(
    HttpRouter.middleware(guards(options.allowHost), { global: true }),
    Layer.effectDiscard(
      Effect.gen(function* () {
        const router = yield* HttpRouter.HttpRouter;
        const store = yield* Store;
        const servers = yield* RcMap.make({
          lookup: (project: string) =>
            HttpRouter.toHttpEffect(layerProjectServer(project, options.version)),
          idleTimeToLive: Duration.infinity,
        });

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
        yield* router.add("*", "/:owner/:project/mcp", (request) =>
          Effect.gen(function* () {
            // An MCP request (a POST) to a project with no database creates
            // it; any other request, a browser's GET included, creates nothing.
            const project = yield* routeProject(store, { create: request.method === "POST" });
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
        yield* addDashboard({ store: options.store });
      }),
    ),
  );

const guards =
  (allowHost: ((host: string) => boolean) | undefined) =>
  <E, R>(httpEffect: Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>) =>
    Effect.flatMap(HttpServerRequest.HttpServerRequest, (request) => {
      const refused =
        (allowHost === undefined ? undefined : refuseHost(request, allowHost)) ??
        refuseWrite(request);
      return refused === undefined ? httpEffect : Effect.succeed(refused);
    });
