// The rule for project names, shared by the server, the CLI's store and the
// directory, whose aliases follow it too.

/** A path segment: letters, digits, `.`, `_` and `-`, other than `.` and `..`. */
const isSegment = (name: string): boolean =>
  /^[A-Za-z0-9._-]+$/.test(name) && name !== "." && name !== "..";

/** Segments no project name may contain: `_` and `-` are reserved for routes. */
const reservedSegments = ["_", "-"];

/**
 * Why `name` can't be a project, or `undefined` when it can: one or more
 * `/`-separated segments, each a path segment other than `_` and `-`. An
 * alias follows the same rule; `kind` says which the message names.
 */
export const projectNameError = (
  name: string,
  kind: "project" | "alias" = "project",
): string | undefined =>
  name.split("/").every((segment) => isSegment(segment) && !reservedSegments.includes(segment))
    ? undefined
    : `${kind} ${JSON.stringify(name)} isn't usable as ${kind === "project" ? "a project name" : "an alias"} (one or more '/'-separated segments of letters, digits, '.', '_' and '-'; no segment empty, '.', '..', '_' or '-')`;

/**
 * Whether two project names or aliases are the same name: equal ignoring
 * case, as the directory compares them. Usable names are ASCII, so this
 * agrees with SQLite's NOCASE.
 */
export const sameProjectName = (a: string, b: string): boolean =>
  a.toLowerCase() === b.toLowerCase();
