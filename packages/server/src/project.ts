import { projectNameError } from "@things/core";
import { Effect } from "effect";
import { type HttpServerRequest, HttpServerResponse } from "effect/http";
import { errorResponse } from "./guard.ts";
import type { Store } from "./Store.ts";

/** The header an MCP request names its project in. */
export const projectHeader = "x-things-project";

/**
 * The project `name` names, through the store's directory: for a project's
 * name or one of its aliases, ignoring case, the project's own name as
 * registered; otherwise `name` as given, a project the directory doesn't have
 * yet, which its first write creates. The CLI resolves a project argument by
 * the same rule (`resolveProjectName` in its StoreDirectory). Read from the
 * directory on every call, so an alias another process adds is seen at once.
 */
export const resolveProjectName = (store: Store["Service"], name: string) =>
  Effect.map(store.directory.resolveProject(name), (project) => project ?? name);

/**
 * Brings the store's directory into agreement with its project databases
 * (`store.projects`, through `Directory.registerDatabases`), as the host does
 * when it opens the store: a database that appeared since (another process
 * created it) is registered, and one renamed since in another case renames
 * its project, so it's listed and served like any other under its
 * database's name. A name the directory refuses, one taken by an alias,
 * stays unregistered and unlisted. Returns the projects with a database.
 */
export const registerDatabases = (store: Store["Service"]) =>
  Effect.gen(function* () {
    const databases = yield* store.projects;
    yield* store.directory.registerDatabases(databases);
    return databases;
  });

/** A directory read that failed for a reason other than a refusal: a 500. */
const directoryFailed = (error: { readonly message: string }) =>
  errorResponse(500, { error: error.message, code: "internal" });

/**
 * The project an MCP request names in its `X-Things-Project` header, by its
 * own name (`resolveProjectName`: an alias, or a name in another case, names
 * its project), or `undefined` when it names none (no header, or an empty
 * one); a project need not exist yet. Registers the databases the directory
 * lacks first (`registerDatabases`). A name that isn't usable is answered
 * with a 400; a directory that can't be read, with a 500.
 */
export const headerProject = (
  store: Store["Service"],
  request: HttpServerRequest.HttpServerRequest,
): Effect.Effect<string | undefined, HttpServerResponse.HttpServerResponse> =>
  Effect.gen(function* () {
    const name = request.headers[projectHeader] ?? "";
    if (name === "") return undefined;
    const invalid = projectNameError(name);
    if (invalid !== undefined) {
      return yield* Effect.fail(
        errorResponse(400, { error: invalid, code: "validation", detail: { project: name } }),
      );
    }
    yield* registerDatabases(store).pipe(Effect.mapError(directoryFailed));
    return yield* resolveProjectName(store, name).pipe(Effect.mapError(directoryFailed));
  });

/**
 * A dashboard path split at its first `-` segment: the project is every
 * segment before it (or the whole path when there is none), joined with `/`,
 * and `rest` is the segments after it, or `undefined` for a project's own
 * page. Each segment is percent-decoded after the split, so an encoded `-`
 * stays in the project, where no name may have it. A trailing `/` is
 * ignored. `undefined` when a segment isn't valid percent-encoding.
 *
 *   /scratch/demo/          { project: "scratch/demo", rest: undefined }
 *   /scratch/demo/-/42      { project: "scratch/demo", rest: ["42"] }
 *   /things/-/api/things    { project: "things", rest: ["api", "things"] }
 */
export const parseDashboardPath = (
  pathname: string,
): { readonly project: string; readonly rest: ReadonlyArray<string> | undefined } | undefined => {
  const segments = pathname.replace(/^\//, "").replace(/\/$/, "").split("/");
  const dash = segments.indexOf("-");
  const encoded = dash < 0 ? segments : segments.slice(0, dash);
  try {
    return {
      project: encoded.map((segment) => decodeURIComponent(segment)).join("/"),
      rest:
        dash < 0
          ? undefined
          : segments.slice(dash + 1).map((segment) => decodeURIComponent(segment)),
    };
  } catch {
    return undefined;
  }
};

/**
 * Whether a request to `/mcp` is a browser loading the dashboard of a project
 * named `mcp`, not an MCP client: a GET that accepts HTML and not an event
 * stream. The dashboard links a project without the trailing `/`, so a
 * reload of that project's page asks for `/mcp`; an MCP client's GET asks
 * for `text/event-stream`, and its other requests are POSTs and DELETEs.
 */
export const isDashboardPageLoad = (method: string, accept: string | null | undefined): boolean =>
  method === "GET" &&
  accept !== null &&
  accept !== undefined &&
  accept.includes("text/html") &&
  !accept.includes("text/event-stream");

/** A project's dashboard path, with the trailing `/` it is served at. */
export const projectPath = (project: string): string =>
  `/${project.split("/").map(encodeURIComponent).join("/")}/`;

/**
 * The existing project a dashboard path names (`parseDashboardPath`), by its
 * own name, with the segments after its `-`, once the databases the
 * directory lacks are registered (`registerDatabases`), or the response to
 * answer instead: a 307 to the same path and `search` under the project's own
 * name for an alias or a name in another case, so a project's pages and API
 * have one address; 404 for a name
 * that is neither a project's nor an alias, or a project with no database;
 * 500 when the store can't be read.
 */
export const routeProject = (
  store: Store["Service"],
  pathname: string,
  search = "",
): Effect.Effect<
  { readonly project: string; readonly rest: ReadonlyArray<string> | undefined },
  HttpServerResponse.HttpServerResponse
> =>
  Effect.gen(function* () {
    const databases = yield* registerDatabases(store).pipe(Effect.mapError(directoryFailed));
    const parsed = parseDashboardPath(pathname);
    if (parsed !== undefined) {
      const project = yield* store.directory
        .resolveProject(parsed.project)
        .pipe(Effect.mapError(directoryFailed));
      if (project !== undefined && project !== parsed.project) {
        const segments = pathname.split("/").slice(1);
        const dash = segments.indexOf("-");
        const rest = dash < 0 ? "" : segments.slice(dash).join("/");
        return yield* Effect.fail(
          HttpServerResponse.redirect(`${projectPath(project)}${rest}${search}`, { status: 307 }),
        );
      }
      if (project !== undefined) {
        if (databases.includes(project)) return parsed;
        return yield* Effect.fail(
          errorResponse(404, {
            error: `project ${project} has no database yet: its first write over MCP creates it`,
            code: "not_found",
            detail: { project },
          }),
        );
      }
    }
    const project = parsed?.project ?? pathname;
    const projects = (yield* store.directory.listProjects.pipe(
      Effect.mapError(directoryFailed),
    )).map((listed) => listed.name);
    return yield* Effect.fail(
      errorResponse(404, {
        error:
          projects.length === 0
            ? `no project ${project}: no projects exist yet`
            : `no project ${project} (existing: ${projects.join(", ")})`,
        code: "not_found",
        detail: { project, existing: projects },
      }),
    );
  });
