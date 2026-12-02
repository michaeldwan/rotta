// The dashboard: the SPA built from packages/web and the JSON API it reads. A project's
// paths are its name, then `-` before what's in it; `-` and `_` are never a
// segment of a name (project.ts), so neither can be read as one.
//
//   GET  /                                 the SPA: the project list
//   GET  /_/projects                       ProjectsResponse: the directory's
//                                          projects, with their aliases, and
//                                          each one's counts (needs you,
//                                          claimed, ready, inbox) and last
//                                          change
//   GET  /_/assets/*                       the SPA's built assets
//   GET  /<project>/                       the SPA: the project's forest
//   GET  /<project>/-/<id>                 the SPA, focused on a thing; an
//                                          imported thing's old id, or a unique
//                                          prefix of it, redirects to its
//                                          integer id
//   GET  /<project>/-/api/forest           Forest: every thing's whole row,
//                                          as a tree, for the Solid SPA
//   GET  /<project>/-/api/things           ThingList: every live thing, open
//                                          and closed, as a list row, outline
//                                          or graph draws it: its own frontier,
//                                          reasons and claim, parents, goal
//                                          counts, other edges as ids, and an
//                                          open thing's summary; no body,
//                                          properties, goal text or comments
//   GET  /<project>/-/api/things/<id>      Thing, with its detail: body,
//                                          comments, ancestors, summary, and
//                                          goals with their stamps
//   POST /<project>/-/api/things           CreateRequest → WriteResult
//   POST /<project>/-/api/move             MoveRequest → BatchWriteResponse
//   POST /<project>/-/api/make-task        MakeTaskRequest → BatchWriteResponse
//   POST /<project>/-/api/close            CloseRequest → BatchWriteResponse;
//                                          closing a plan takes its open
//                                          notes out of it, to the inbox
//   POST /<project>/-/api/things/<id>/status
//                                          StatusWriteRequest → WriteResult
//   POST /<project>/-/api/things/<id>/reopen
//                                          ReopenRequest → WriteResult
//   POST /<project>/-/api/things/<id>/approve
//                                          ApproveRequest → ApproveResponse
//   POST /<project>/-/api/things/<id>/comments
//                                          CommentRequest → Comment
//   POST /<project>/-/api/things/<id>/release
//                                          ReleaseRequest (`{}`) →
//                                          ReleaseResponse; records the
//                                          release as a comment
//   GET  /<project>/-/api/search?q=        SearchResponse
//   GET  /<project>/-/api/version          VersionResponse
//   GET  /<project>/-/api/meta             Meta
//
// A host whose Meta says `changes: "socket"` answers /<project>/-/api/changes
// itself, as a WebSocket that pushes each new VersionResponse; the app has
// no such route.
//
// <project> is the name as it is, slashes included (`/scratch/demo/-/42`). A
// project's alias redirects (307) to the same path under the project's own
// name. A project with no database has no paths: the dashboard creates none. The
// shapes are the core's (`@things/core/dashboard`), and responses are encoded
// strictly: a field the schema doesn't name fails the response rather than
// being dropped.
//
// Every write is recorded with agent `web` and the request's user when the
// host's Identity names one. A write over things the client has seen sends
// the status it saw for each as `from`, and is refused with a 409 `conflict`,
// writing nothing, when one no longer has it. A batch is all or nothing. A
// failure answers ApiError, `{error, code, detail?}`, with the HTTP status the
// code implies; a refusal from the core carries the code and message its MCP
// tool gives.
import { Caller, type IdCounter } from "@things/core";
import type { SqlClient } from "effect/sql/SqlClient";
import * as Dashboard from "@things/core/dashboard";
import { Cause, Context, Duration, Effect, Layer, Option, RcMap, Schema } from "effect";
import { HttpRouter, HttpServerRequest, HttpServerResponse, Mime } from "effect/http";
import { errorResponse } from "./guard.ts";
import { Identity } from "./Identity.ts";
import { projectPath, registerDatabases, routeProject } from "./project.ts";
import { Store } from "./Store.ts";
import { notifyingDatabase } from "./summaries.ts";

/**
 * The SPA's build, which the host provides: the Node host serves `@things/web/assets`.
 * Without it the API still serves and the pages answer 503.
 */
export class DashboardAssets extends Context.Service<
  DashboardAssets,
  {
    /** A file of the build by its path in it (`index.html`, `_/assets/index-….js`), if there is one. */
    readonly read: (path: string) => Effect.Effect<Option.Option<Uint8Array>>;
  }
>()("@things/server/DashboardAssets") {}

/** `DashboardAssets` over a build's files, each one's bytes by its path in the build. */
export const layerDashboardAssets = (files: ReadonlyMap<string, Uint8Array>) =>
  Layer.succeed(
    DashboardAssets,
    DashboardAssets.of({ read: (path) => Effect.succeed(Option.fromNullishOr(files.get(path))) }),
  );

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
    case "claim_held":
    case "cycle":
    case "duplicate_edge":
    case "foreign_note_parent":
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
  const encode = HttpServerResponse.schemaJson(schema, { onExcessProperty: "error" });
  return (value: A) =>
    encode(value, { headers: { "cache-control": "no-store" } }).pipe(Effect.orDie);
};

/** A write's body is a few short fields, or a batch of ids; 64 KiB is generous. */
const maxWriteBody = 64 * 1024;

/** Reads a write's body: too large, not JSON, and not a `schema` are each refused. */
const readBody = <A, I>(request: HttpServerRequest.HttpServerRequest, schema: Schema.Codec<A, I>) =>
  Effect.gen(function* () {
    const tooLarge: Refusal = {
      message: `request body too large: the limit is ${maxWriteBody} bytes`,
      code: "too_large",
      detail: { limit: maxWriteBody },
    };
    if (Number(request.headers["content-length"] ?? 0) > maxWriteBody) {
      return yield* Effect.fail(tooLarge);
    }
    const text = yield* request.text.pipe(
      Effect.mapError((error): Refusal => ({
        message: error.message,
        code: "invalid_json",
        detail: {},
      })),
    );
    if (new TextEncoder().encode(text).length > maxWriteBody) return yield* Effect.fail(tooLarge);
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
    return yield* Schema.decodeUnknownEffect(schema)(parsed, {
      onExcessProperty: "error",
      errors: "all",
    }).pipe(
      Effect.mapError((error): Refusal => ({
        message: error.message,
        code: "validation",
        detail: {},
      })),
    );
  });

/** A 404 naming the method and path no route answers. */
const noRoute = (request: HttpServerRequest.HttpServerRequest, what: string) =>
  errorResponse(404, {
    error: `no ${what} ${request.method} ${new URL(request.url, "http://x").pathname}`,
    code: "not_found",
  });

/**
 * The dashboard's routes, added to the app's router: `/`, `/_/projects` and
 * `/_/assets/*`, and a catch-all for the project paths. Returns the
 * catch-all's handler, for a route that matches a path the dashboard owns
 * (`/mcp/`, the project `mcp`'s page) to hand it on.
 */
export const addDashboard = (options: {
  readonly store?: { readonly path: string; readonly live: boolean } | undefined;
  readonly dataVersion?: ((project: string) => Effect.Effect<number>) | undefined;
  readonly changes?: Dashboard.Meta["changes"] | undefined;
  readonly projectActivity?:
    | ((project: string) => Effect.Effect<Dashboard.ProjectActivity | undefined, unknown>)
    | undefined;
}) =>
  Effect.gen(function* () {
    const router = yield* HttpRouter.HttpRouter;
    const store = yield* Store;
    const identity = yield* Identity;
    const assets = yield* Effect.serviceOption(DashboardAssets);
    const storeInfo = options.store ?? { path: "", live: true };

    // Each project's database, opened on its first request and kept. Unless
    // the host counts its own data version, the watermark is a second
    // connection that only reads `PRAGMA data_version`, so it sees every
    // write, this API's included.
    const connections = yield* RcMap.make({
      lookup: (project: string) =>
        Effect.gen(function* () {
          const database = yield* Layer.build(notifyingDatabase(store, project));
          const version =
            options.dataVersion?.(project) ??
            Dashboard.dataVersion.pipe(
              Effect.provideContext(yield* Layer.build(store.database(project))),
            );
          return { database, version };
        }).pipe(Effect.orDie),
      idleTimeToLive: Duration.infinity,
    });

    /** Runs an API handler with the project's database, answering a refusal as its response. */
    const withDatabase = <E extends Refusal>(
      project: string,
      handler: Effect.Effect<HttpServerResponse.HttpServerResponse, E, SqlClient | IdCounter>,
    ) =>
      Effect.flatMap(RcMap.get(connections, project), ({ database }) =>
        handler.pipe(
          Effect.catch((error) => Effect.succeed(refuse(error))),
          Effect.provideContext(database),
        ),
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

    /**
     * A thing's page: the SPA, unless `id` is an imported thing's old id, or a
     * unique prefix of it, which redirects to its integer id.
     */
    const thingPage = (project: string, id: string, search: string) =>
      Effect.gen(function* () {
        const ref = Dashboard.parseThingRef(id);
        if (Option.isNone(ref) || ref.value._tag !== "Alias") return yield* shell;
        const { database } = yield* RcMap.get(connections, project);
        const found = yield* Dashboard.thingDetail(id).pipe(
          Effect.option,
          Effect.provideContext(database),
        );
        if (Option.isNone(found)) return yield* shell;
        return HttpServerResponse.redirect(`${projectPath(project)}-/${found.value.id}${search}`, {
          status: 301,
        });
      });

    /**
     * Runs a write: reads its body as `request`, runs `run` as agent `web` and
     * the request's user, and encodes its result as `response`.
     */
    const write = <Req, ReqI, Res, ResI>(
      project: string,
      request: HttpServerRequest.HttpServerRequest,
      requestSchema: Schema.Codec<Req, ReqI>,
      responseSchema: Schema.Codec<Res, ResI>,
      run: (body: Req) => Effect.Effect<Res, Dashboard.WriteError, Dashboard.WriteServices>,
    ) =>
      withDatabase(
        project,
        Effect.gen(function* () {
          const body = yield* readBody(request, requestSchema);
          const user = yield* identity.user(request);
          const result = yield* run(body).pipe(
            Effect.provideService(Caller, {
              actor: { agent: "web", ...(user === undefined ? {} : { user }) },
            }),
          );
          return yield* json(responseSchema)(result);
        }),
      );

    /** A project's API: `route` is the path's segments after `/-/api/`. */
    const api = (
      project: string,
      request: HttpServerRequest.HttpServerRequest,
      route: ReadonlyArray<string>,
    ) => {
      const [first, id, last, ...extra] = route;
      if (request.method === "GET" && route.length === 1) {
        switch (first) {
          case "forest":
            return withDatabase(project, Effect.flatMap(Dashboard.forest, json(Dashboard.Forest)));
          case "things":
            return withDatabase(
              project,
              Effect.flatMap(Dashboard.thingList, json(Dashboard.ThingList)),
            );
          case "search":
            return withDatabase(
              project,
              Effect.flatMap(
                Dashboard.search(new URL(request.url, "http://x").searchParams.get("q") ?? ""),
                json(Dashboard.SearchResponse),
              ),
            );
          case "version":
            return Effect.gen(function* () {
              const version = yield* Effect.flatMap(
                RcMap.get(connections, project),
                (connection) => connection.version,
              );
              return yield* json(Dashboard.VersionResponse)({ data_version: version });
            });
          case "meta":
            return json(Dashboard.Meta)({
              project,
              ...Dashboard.vocabulary,
              store: storeInfo,
              changes: options.changes ?? "poll",
            });
        }
      }
      if (request.method === "POST" && route.length === 1) {
        switch (first) {
          case "things":
            return write(project, request, Dashboard.CreateRequest, Dashboard.WriteResult, (body) =>
              Dashboard.createFromDashboard(body),
            );
          case "move":
            return write(
              project,
              request,
              Dashboard.MoveRequest,
              Dashboard.BatchWriteResponse,
              Dashboard.moveThings,
            );
          case "make-task":
            return write(
              project,
              request,
              Dashboard.MakeTaskRequest,
              Dashboard.BatchWriteResponse,
              Dashboard.makeTasks,
            );
          case "close":
            return write(
              project,
              request,
              Dashboard.CloseRequest,
              Dashboard.BatchWriteResponse,
              Dashboard.closeThings,
            );
        }
      }
      if (first === "things" && id !== undefined && extra.length === 0) {
        if (request.method === "GET" && last === undefined) {
          return withDatabase(
            project,
            Effect.flatMap(Dashboard.thingDetail(id), json(Dashboard.Thing)),
          );
        }
        if (request.method === "POST") {
          switch (last) {
            case "status":
              return write(
                project,
                request,
                Dashboard.StatusWriteRequest,
                Dashboard.WriteResult,
                (body) => Dashboard.writeStatus(id, body),
              );
            case "reopen":
              return write(
                project,
                request,
                Dashboard.ReopenRequest,
                Dashboard.WriteResult,
                (body) => Dashboard.reopenThing(id, body),
              );
            case "approve":
              return write(
                project,
                request,
                Dashboard.ApproveRequest,
                Dashboard.ApproveResponse,
                (body) => Dashboard.approveGoals(id, body),
              );
            case "comments":
              return write(project, request, Dashboard.CommentRequest, Dashboard.Comment, (body) =>
                Dashboard.addComment(id, body),
              );
            case "release":
              return write(
                project,
                request,
                Dashboard.ReleaseRequest,
                Dashboard.ReleaseResponse,
                () => Dashboard.releaseClaim(id),
              );
          }
        }
      }
      return Effect.succeed(noRoute(request, "API route"));
    };

    /**
     * Every path under a project: `/<project>/` its page, `/<project>/-/<id>`
     * a thing's page, and `/<project>/-/api/…` its API. The project is the
     * path before the first `-` segment, and has to exist.
     */
    const projectRoutes = (request: HttpServerRequest.HttpServerRequest) =>
      Effect.gen(function* () {
        const url = new URL(request.url, "http://x");
        const { project, rest = [] } = yield* routeProject(store, url.pathname, url.search);
        const [first, ...more] = rest;
        if (first === "api") return yield* api(project, request, more);
        if (request.method === "GET") {
          if (first === undefined) return yield* shell;
          if (more.length === 0) return yield* thingPage(project, first, url.search);
        }
        return noRoute(request, "dashboard route");
      }).pipe(
        Effect.scoped,
        Effect.catchIf(HttpServerResponse.isHttpServerResponse, Effect.succeed),
        Effect.catchCause(internal),
      );

    yield* router.add("GET", "/", shell);
    yield* router.add("GET", "/_/assets/*", (request) =>
      page(new URL(request.url, "http://x").pathname.slice(1)),
    );
    /**
     * A project's counts and last change, read on its shared connection
     * unless the host reads them itself; `undefined` when they can't be read,
     * such as from a database a newer build migrated.
     */
    const activity = (project: string) =>
      (
        options.projectActivity?.(project) ??
        Effect.scoped(
          Effect.flatMap(store.connection(project), (database) =>
            Effect.provideContext(Dashboard.projectActivity, database),
          ),
        )
      ).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning(`project ${project}: counts not read`, cause).pipe(
            Effect.as(undefined),
          ),
        ),
      );

    yield* router.add(
      "GET",
      "/_/projects",
      Effect.gen(function* () {
        const databases = new Set(yield* registerDatabases(store));
        const projects = yield* store.directory.listProjects;
        // A registration can outlive its database (a crash before the first
        // write's file, a file deleted by hand); listing it would link to a 404.
        const listed = yield* Effect.forEach(
          projects.filter(({ name }) => databases.has(name)),
          ({ name, aliases }) =>
            Effect.map(activity(name), (read) => ({
              project: name,
              aliases,
              ...(read === undefined ? {} : read),
            })),
          { concurrency: 8 },
        );
        return yield* json(Dashboard.ProjectsResponse)({ projects: listed });
      }).pipe(Effect.catchCause(internal)),
    );
    yield* router.add("*", "/*", projectRoutes);
    return projectRoutes;
  });
