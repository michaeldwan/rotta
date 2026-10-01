import { Effect } from "effect";
import { HttpRouter, type HttpServerResponse } from "effect/http";
import { errorResponse } from "./guard.ts";
import type { Store } from "./Store.ts";

/** A path segment usable as an owner or project name. */
export const isSegment = (name: string): boolean =>
  /^[A-Za-z0-9._-]+$/.test(name) && name !== "." && name !== "..";

/** Project names no project may take: `_` is reserved for global routes. */
const reservedProjects = ["_"];

/**
 * Why `name` can't be a project, or `undefined` when it can: it must be a path
 * segment and not reserved.
 */
export const projectNameError = (name: string): string | undefined =>
  isSegment(name) && !reservedProjects.includes(name)
    ? undefined
    : `project ${JSON.stringify(name)} isn't usable as a project name (use letters, digits, '.', '_' and '-'; not ${reservedProjects.join(" or ")})`;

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

/**
 * The project a `/:owner/:project/…` route names, or the response to answer
 * instead: 404 for another owner, or for a project with no database unless
 * `create`; 500 when the store can't be read. With `create`, a project with no
 * database is returned too when its name is usable (opening it creates the
 * database), and a name that isn't is a 400.
 */
export const routeProject = (
  store: Store["Service"],
  options: { readonly create?: boolean } = {},
): Effect.Effect<string, HttpServerResponse.HttpServerResponse, HttpRouter.RouteContext> =>
  Effect.gen(function* () {
    const { owner, project = "" } = yield* HttpRouter.params;
    const projects = yield* store.projects.pipe(
      Effect.catchTag("StoreError", (error) =>
        Effect.fail(errorResponse(500, { error: error.message, code: "internal" })),
      ),
    );
    if (owner === store.owner && projects.includes(project)) return project;
    if (owner !== store.owner || options.create !== true) {
      const configured = projects.map((name) => `${store.owner}/${name}`);
      return yield* Effect.fail(
        errorResponse(404, {
          error:
            configured.length === 0
              ? `no project ${owner}/${project}: no projects exist yet`
              : `no project ${owner}/${project} (existing: ${configured.join(", ")})`,
          code: "not_found",
          detail: { owner, project, configured },
        }),
      );
    }
    const invalid = projectNameError(project);
    if (invalid !== undefined) {
      return yield* Effect.fail(
        errorResponse(400, { error: invalid, code: "validation", detail: { owner, project } }),
      );
    }
    const existing = projectNameClash(projects, project);
    if (existing !== undefined) {
      return yield* Effect.fail(
        errorResponse(400, {
          error: `project ${owner}/${project} differs only in case from the existing ${store.owner}/${existing}`,
          code: "validation",
          detail: { owner, project, existing: `${store.owner}/${existing}` },
        }),
      );
    }
    return project;
  });
