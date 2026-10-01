// The dashboard: the SPA built from web/ and the JSON API it reads.
//
//   GET  /                                   the SPA: the project list
//   GET  /_/projects                         ProjectsResponse
//   GET  /_/assets/*                         the SPA's built assets
//   GET  /{owner}/{project}/                 the SPA: the project's forest
//   GET  /{owner}/{project}/{id}             the SPA, focused on a thing; an
//                                            imported thing's old id, or a unique
//                                            prefix of it, redirects to its
//                                            integer id
//   GET  /{owner}/{project}/api/forest       Forest
//   GET  /{owner}/{project}/api/things/{id}  Thing, with its detail
//   POST /{owner}/{project}/api/things/{id}/status
//                                            StatusWriteRequest → StatusWriteResponse,
//                                            409 conflict on a stale `from`
//   GET  /{owner}/{project}/api/search?q=    SearchResponse
//   GET  /{owner}/{project}/api/version      VersionResponse
//   GET  /{owner}/{project}/api/meta         Meta
//
// The shapes are the core's (`@things/core/dashboard`). A failure answers
// `{error, code, detail?}`, with the HTTP status the code implies.
import { Caller, type IdCounter, parseThingRef } from "@things/core";
import type { SqlClient } from "effect/sql/SqlClient";
import * as Dashboard from "@things/core/dashboard";
import { Cause, Context, Duration, Effect, Layer, Option, RcMap, Schema } from "effect";
import { HttpRouter, HttpServerRequest, HttpServerResponse, Mime } from "effect/http";
import { errorResponse } from "./guard.ts";
import { routeProject } from "./project.ts";
import { Store } from "./Store.ts";

/**
 * The SPA's build, which the host provides: the Node host reads `web/dist`.
 * Without it the API still serves and the pages answer 503.
 */
export class DashboardAssets extends Context.Service<
  DashboardAssets,
  {
    /** A file of the build by its path in it (`index.html`, `_/assets/index-….js`), if there is one. */
    readonly read: (path: string) => Effect.Effect<Option.Option<Uint8Array>>;
  }
>()("@things/server/DashboardAssets") {}

/** A refusal's HTTP status, from its code. */
export const httpStatusFor = (code: string): number => {
  switch (code) {
    case "not_found":
      return 404;
    case "validation":
    case "invalid_json":
    case "ambiguous_prefix":
    case "empty_update":
      return 400;
    case "conflict":
    case "open_descendants":
    case "unachieved_goals":
    case "task_parent_required":
    case "goals_require_plan":
      return 409;
    case "too_large":
      return 413;
    default:
      return 500;
  }
};

interface Refusal {
  readonly message: string;
  readonly code: string;
  readonly detail: Record<string, unknown>;
}

const refuse = (error: Refusal) =>
  errorResponse(httpStatusFor(error.code), {
    error: error.message,
    code: error.code,
    ...(Object.keys(error.detail).length === 0 ? {} : { detail: error.detail }),
  });

/** A defect's 500, naming the error it squashes to rather than the whole Cause. */
const internal = (cause: Cause.Cause<unknown>) => {
  const error = Cause.squash(cause);
  return Effect.logError("dashboard request failed", cause).pipe(
    Effect.as(
      errorResponse(500, {
        error: error instanceof Error ? error.message : String(error),
        code: "internal",
      }),
    ),
  );
};

const json = <A, I>(schema: Schema.Codec<A, I>) => {
  const encode = HttpServerResponse.schemaJson(schema);
  return (value: A) =>
    encode(value, { headers: { "cache-control": "no-store" } }).pipe(Effect.orDie);
};

/** A status write's body is a few short fields; 64 KiB is generous. */
const maxStatusBody = 64 * 1024;

const decodeStatusWrite = Schema.decodeUnknownEffect(Dashboard.StatusWriteRequest);

/** Reads a status write's body: too large, not JSON, and not a StatusWriteRequest are each refused. */
const readStatusBody = (request: HttpServerRequest.HttpServerRequest) =>
  Effect.gen(function* () {
    const tooLarge: Refusal = {
      message: `request body too large: the limit is ${maxStatusBody} bytes`,
      code: "too_large",
      detail: { limit: maxStatusBody },
    };
    if (Number(request.headers["content-length"] ?? 0) > maxStatusBody) {
      return yield* Effect.fail(tooLarge);
    }
    const text = yield* request.text.pipe(
      Effect.mapError((error): Refusal => ({
        message: error.message,
        code: "invalid_json",
        detail: {},
      })),
    );
    if (new TextEncoder().encode(text).length > maxStatusBody) return yield* Effect.fail(tooLarge);
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch (error) {
      return yield* Effect.fail<Refusal>({
        message: `invalid JSON: ${error instanceof Error ? error.message : String(error)}`,
        code: "invalid_json",
        detail: {},
      });
    }
    return yield* decodeStatusWrite(parsed, { onExcessProperty: "error", errors: "all" }).pipe(
      Effect.mapError((error): Refusal => ({
        message: error.message,
        code: "validation",
        detail: {},
      })),
    );
  });

/** The dashboard's routes, added to the app's router. */
export const addDashboard = (options: {
  readonly store?: { readonly path: string; readonly live: boolean } | undefined;
}) =>
  Effect.gen(function* () {
    const router = yield* HttpRouter.HttpRouter;
    const store = yield* Store;
    const assets = yield* Effect.serviceOption(DashboardAssets);
    const storeInfo = options.store ?? { path: "", live: true };

    // Each project's database, opened on its first request and kept. The
    // watermark is a second connection that only reads `PRAGMA data_version`,
    // so it sees every write, this API's included.
    const connections = yield* RcMap.make({
      lookup: (project: string) =>
        Effect.gen(function* () {
          const database = yield* Layer.build(store.database(project));
          const watermark = yield* Layer.build(store.database(project));
          return { database, watermark };
        }).pipe(Effect.orDie),
      idleTimeToLive: Duration.infinity,
    });

    /** Runs a project's API handler with its database, answering a refusal or a defect. */
    const api = <
      E extends Refusal,
      R extends SqlClient | IdCounter | HttpServerRequest.HttpServerRequest,
    >(
      handler: (context: {
        readonly project: string;
        readonly request: HttpServerRequest.HttpServerRequest;
        readonly params: Readonly<Record<string, string | undefined>>;
      }) => Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>,
    ) =>
      Effect.gen(function* () {
        const project = yield* routeProject(store);
        const request = yield* HttpServerRequest.HttpServerRequest;
        const params = yield* HttpRouter.params;
        const { database } = yield* RcMap.get(connections, project);
        return yield* handler({ project, request, params }).pipe(
          Effect.catch((error) => Effect.succeed(refuse(error))),
          Effect.provideContext(database),
        );
      }).pipe(
        Effect.scoped,
        Effect.catchIf(HttpServerResponse.isHttpServerResponse, Effect.succeed),
        Effect.catchCause(internal),
      );

    const page = (path: string) =>
      Option.match(assets, {
        onNone: () =>
          Effect.succeed(
            HttpServerResponse.text(
              "the dashboard isn't built: run `mise run web-build`, then restart the server\n",
              { status: 503 },
            ),
          ),
        onSome: (dist) =>
          Effect.map(dist.read(path), (file) =>
            Option.match(file, {
              onNone: () =>
                path === "index.html"
                  ? HttpServerResponse.text(
                      "the dashboard isn't built: run `mise run web-build`, then restart the server\n",
                      { status: 503 },
                    )
                  : errorResponse(404, { error: `no file ${path}`, code: "not_found" }),
              onSome: (bytes) =>
                HttpServerResponse.uint8Array(bytes, {
                  contentType: Option.getOrElse(
                    Mime.getType(path),
                    () => "application/octet-stream",
                  ),
                  headers: {
                    "cache-control":
                      path === "index.html" ? "no-cache" : "public, max-age=31536000, immutable",
                  },
                }),
            }),
          ),
      });

    const shell = page("index.html");

    yield* router.add("GET", "/", shell);
    yield* router.add("GET", "/_/assets/*", (request) =>
      page(new URL(request.url, "http://x").pathname.slice(1)),
    );
    yield* router.add(
      "GET",
      "/_/projects",
      Effect.gen(function* () {
        const projects = yield* store.projects;
        return yield* json(Dashboard.ProjectsResponse)({
          projects: projects.map((project) => ({ owner: store.owner, project })),
        });
      }).pipe(Effect.catchCause(internal)),
    );

    yield* router.add(
      "GET",
      "/:owner/:project",
      routeProject(store).pipe(
        Effect.andThen(shell),
        Effect.catchIf(HttpServerResponse.isHttpServerResponse, Effect.succeed),
      ),
    );
    yield* router.add(
      "GET",
      "/:owner/:project/:id",
      Effect.gen(function* () {
        const project = yield* routeProject(store);
        const { id } = yield* HttpRouter.params;
        if (id === undefined) return yield* shell;
        const ref = parseThingRef(id);
        if (Option.isNone(ref) || ref.value._tag !== "Alias") return yield* shell;
        const { database } = yield* RcMap.get(connections, project);
        const found = yield* Dashboard.thingDetail(id).pipe(
          Effect.option,
          Effect.provideContext(database),
        );
        if (Option.isNone(found)) return yield* shell;
        const request = yield* HttpServerRequest.HttpServerRequest;
        const search = new URL(request.url, "http://x").search;
        return HttpServerResponse.redirect(
          `/${store.owner}/${project}/${found.value.id}${search}`,
          { status: 301 },
        );
      }).pipe(
        Effect.scoped,
        Effect.catchIf(HttpServerResponse.isHttpServerResponse, Effect.succeed),
        Effect.catchCause(internal),
      ),
    );

    yield* router.add(
      "GET",
      "/:owner/:project/api/forest",
      api(() => Effect.flatMap(Dashboard.forest, json(Dashboard.Forest))),
    );
    yield* router.add(
      "GET",
      "/:owner/:project/api/things/:id",
      api(({ params }) =>
        Effect.flatMap(Dashboard.thingDetail(params["id"] ?? ""), json(Dashboard.Thing)),
      ),
    );
    yield* router.add(
      "POST",
      "/:owner/:project/api/things/:id/status",
      api(({ params, request }) =>
        Effect.gen(function* () {
          const body = yield* readStatusBody(request);
          const result = yield* Dashboard.writeStatus(params["id"] ?? "", body).pipe(
            Effect.provideService(Caller, { actor: store.owner }),
          );
          return yield* json(Dashboard.StatusWriteResponse)(result);
        }),
      ),
    );
    yield* router.add(
      "GET",
      "/:owner/:project/api/search",
      api(({ request }) =>
        Effect.flatMap(
          Dashboard.search(new URL(request.url, "http://x").searchParams.get("q") ?? ""),
          json(Dashboard.SearchResponse),
        ),
      ),
    );
    yield* router.add(
      "GET",
      "/:owner/:project/api/version",
      Effect.gen(function* () {
        const project = yield* routeProject(store);
        const { watermark } = yield* RcMap.get(connections, project);
        const version = yield* Dashboard.dataVersion.pipe(Effect.provideContext(watermark));
        return yield* json(Dashboard.VersionResponse)({ data_version: version });
      }).pipe(
        Effect.scoped,
        Effect.catchIf(HttpServerResponse.isHttpServerResponse, Effect.succeed),
        Effect.catchCause(internal),
      ),
    );
    yield* router.add(
      "GET",
      "/:owner/:project/api/meta",
      api(({ project }) =>
        json(Dashboard.Meta)({
          owner: store.owner,
          project,
          ...Dashboard.vocabulary,
          store: storeInfo,
        }),
      ),
    );
    yield* router.add("*", "/:owner/:project/api/*", (request) =>
      Effect.succeed(
        errorResponse(404, {
          error: `no API route ${request.method} ${new URL(request.url, "http://x").pathname}`,
          code: "not_found",
        }),
      ),
    );
  });
