import { Effect } from "effect";
import type { HttpServerRequest, HttpServerResponse } from "effect/http";
import { errorResponse } from "./guard.ts";
import type { Store } from "./Store.ts";

/** A path segment: letters, digits, `.`, `_` and `-`, other than `.` and `..`. */
export const isSegment = (name: string): boolean =>
  /^[A-Za-z0-9._-]+$/.test(name) && name !== "." && name !== "..";

/** Segments no project name may contain: `_` and `-` are reserved for routes. */
const reservedSegments = ["_", "-"];

/**
 * Why `name` can't be a project, or `undefined` when it can: one or more
 * `/`-separated segments, each a path segment other than `_` and `-`.
 */
export const projectNameError = (name: string): string | undefined =>
  name.split("/").every((segment) => isSegment(segment) && !reservedSegments.includes(segment))
    ? undefined
    : `project ${JSON.stringify(name)} isn't usable as a project name (one or more '/'-separated segments of letters, digits, '.', '_' and '-'; no segment empty, '.', '..', '_' or '-')`;

/**
 * The existing project `name` differs from only in case, or `undefined`. On a
 * case-insensitive filesystem such a name opens the existing project's
 * database as a second project.
 */
export const projectNameClash = (
  projects: ReadonlyArray<string>,
  name: string,
): string | undefined =>
  projects.find((project) => project !== name && project.toLowerCase() === name.toLowerCase());

/** The header an MCP request names its project in. */
export const projectHeader = "x-things-project";

/**
 * The project an MCP request names in its `X-Things-Project` header, or
 * `undefined` when it names none (no header, or an empty one); a project need
 * not exist yet. A name that isn't usable, or that differs only in case from
 * an existing project's, is answered with a 400; a store that can't be read,
 * with a 500.
 */
export const headerProject = (
  store: Store["Service"],
  request: HttpServerRequest.HttpServerRequest,
): Effect.Effect<string | undefined, HttpServerResponse.HttpServerResponse> =>
  Effect.gen(function* () {
    const project = request.headers[projectHeader] ?? "";
    if (project === "") return undefined;
    const invalid = projectNameError(project);
    if (invalid !== undefined) {
      return yield* Effect.fail(
        errorResponse(400, { error: invalid, code: "validation", detail: { project } }),
      );
    }
    const projects = yield* listProjects(store);
    const existing = projectNameClash(projects, project);
    if (existing !== undefined) {
      return yield* Effect.fail(
        errorResponse(400, {
          error: `project ${JSON.stringify(project)} differs only in case from the existing ${JSON.stringify(existing)}`,
          code: "validation",
          detail: { project, existing },
        }),
      );
    }
    return project;
  });

const listProjects = (store: Store["Service"]) =>
  store.projects.pipe(
    Effect.catchTag("StoreError", (error) =>
      Effect.fail(errorResponse(500, { error: error.message, code: "internal" })),
    ),
  );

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
 *   /things/-/api/forest    { project: "things", rest: ["api", "forest"] }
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

/** A project's dashboard path, with the trailing `/` it is served at. */
export const projectPath = (project: string): string =>
  `/${project.split("/").map(encodeURIComponent).join("/")}/`;

/**
 * The existing project a dashboard path names (`parseDashboardPath`), with
 * the segments after its `-`, or the response to answer instead: 404 for a
 * name that isn't a project or a project with no database, 500 when the store
 * can't be read.
 */
export const routeProject = (
  store: Store["Service"],
  pathname: string,
): Effect.Effect<
  { readonly project: string; readonly rest: ReadonlyArray<string> | undefined },
  HttpServerResponse.HttpServerResponse
> =>
  Effect.gen(function* () {
    const parsed = parseDashboardPath(pathname);
    const projects = yield* listProjects(store);
    if (parsed !== undefined && projects.includes(parsed.project)) return parsed;
    const project = parsed?.project ?? pathname;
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
