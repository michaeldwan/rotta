// Where a project's page is, as its path says it. The server reads the same
// grammar (packages/server/src/project.ts, `parseDashboardPath`):
//
//   /<project>/            the project
//   /<project>/-/<id>      a thing in it, by its integer id
//
// <project> is the project's name, slashes included (`/scratch/demo/-/42`):
// every segment before the first `-` segment, which no name has. In the
// thing's position an imported thing's old 16-character id, or a unique
// prefix of it, is redirected by the server to the integer id on a page
// load; the app resolves one it meets otherwise through the detail read.

/** A project's page: the project, and the raw thing segment after its `-`, when there is one. */
export interface ProjectLocation {
  readonly project: string;
  readonly thing: string | undefined;
}

/**
 * Reads the path after the first `/`, its segments already decoded: the
 * project is every segment before the first `-`, and the thing the one
 * segment after it. Anything else, such as no project or a segment after the
 * thing's, is no page: `undefined`.
 */
export const parseProjectPath = (rest: string): ProjectLocation | undefined => {
  const segments = rest
    .split("/")
    .filter((segment, i, all) => !(segment === "" && i === all.length - 1));
  const dash = segments.indexOf("-");
  const projectSegments = dash < 0 ? segments : segments.slice(0, dash);
  if (projectSegments.length === 0 || projectSegments.some((segment) => segment === ""))
    return undefined;
  const project = projectSegments.join("/");
  if (dash < 0) return { project, thing: undefined };
  const after = segments.slice(dash + 1);
  if (after.length === 0) return { project, thing: undefined };
  if (after.length > 1 || after[0] === "") return undefined;
  return { project, thing: after[0] };
};

/** The path after the first `/` for a project, or a thing in it: the inverse of `parseProjectPath`. */
export const projectRest = (project: string, thing?: number | string): string =>
  thing === undefined ? project : `${project}/-/${thing}`;

/** A thing segment's integer id, or undefined when it isn't one (an old id or a prefix of one). */
export const parseThingId = (raw: string | undefined): number | undefined => {
  if (raw === undefined || !/^[1-9][0-9]*$/.test(raw)) return undefined;
  const id = Number(raw);
  return Number.isSafeInteger(id) ? id : undefined;
};

/** A project's API path: `/<project>/-/api`, each segment of the name encoded. */
export const apiBase = (project: string): string =>
  `/${project.split("/").map(encodeURIComponent).join("/")}/-/api`;
