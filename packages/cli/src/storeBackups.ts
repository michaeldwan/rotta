// Backups across a store directory: `backups/<project>/` for each project, `<project>`
// its file name (`projectFileName`).
import { projectNameError, StoreError } from "@things/server";
import { Effect } from "effect";
import { existsSync, readdirSync } from "node:fs";
import { BackupError, type BackupFile, create, list, prune, runPeriodic } from "./backup.ts";
import { listProjects, paths, projectFromFileName } from "./StoreDirectory.ts";

/** A backup and the project it belongs to, as the `backup` commands print it. */
export type ProjectBackup = { readonly project: string } & BackupFile;

const withProject = (project: string) => (files: ReadonlyArray<BackupFile>) =>
  files.map((file): ProjectBackup => ({ project, ...file }));

const refuseName = (project: string) => {
  const invalid = projectNameError(project);
  return invalid === undefined ? Effect.void : Effect.fail(new StoreError({ message: invalid }));
};

/**
 * The projects with a backups directory, by name and sorted: the directories
 * under `backups/` whose names map back to a usable project name. A project
 * whose database is gone still has its backups listed and pruned. The Go CLI's
 * backups there are files, not directories.
 */
export const projectsWithBackups = (
  dir: string,
): Effect.Effect<ReadonlyArray<string>, BackupError> =>
  Effect.try({
    try: () => {
      const root = paths(dir).backupsRoot;
      if (!existsSync(root)) return [];
      return readdirSync(root, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => projectFromFileName(entry.name))
        .filter((project) => project !== undefined)
        .toSorted();
    },
    catch: (cause) =>
      new BackupError({
        message: `backup: read directory ${paths(dir).backupsRoot}: ${String(cause)}`,
        cause,
      }),
  });

/**
 * A manual backup of `project`, or of every project when it's omitted, each
 * followed by retention as the Go CLI does.
 */
export const createBackups = (dir: string, project: string | undefined, now: number) =>
  Effect.gen(function* () {
    let projects: ReadonlyArray<string>;
    if (project === undefined) {
      projects = yield* listProjects(dir);
    } else {
      yield* refuseName(project);
      if (!existsSync(paths(dir).database(project))) {
        return yield* new StoreError({ message: `no project ${project} in ${dir}` });
      }
      projects = [project];
    }
    const created: Array<ProjectBackup> = [];
    for (const name of projects) {
      const backups = paths(dir).backups(name);
      const file = yield* create(paths(dir).database(name), backups, "manual", now);
      yield* prune(backups, now);
      created.push({ project: name, ...file });
    }
    return created;
  });

const eachProject = <A>(
  dir: string,
  project: string | undefined,
  run: (project: string) => Effect.Effect<ReadonlyArray<A>, BackupError>,
) =>
  Effect.gen(function* () {
    if (project !== undefined) yield* refuseName(project);
    const projects = project === undefined ? yield* projectsWithBackups(dir) : [project];
    const results: Array<A> = [];
    for (const name of projects) results.push(...(yield* run(name)));
    return results;
  });

/**
 * The backups of `project`, or of every project, newest first within each.
 * Doesn't open any database, so it works when one is corrupt.
 */
export const listBackups = (dir: string, project: string | undefined) =>
  eachProject(dir, project, (name) =>
    Effect.map(list(paths(dir).backups(name)), withProject(name)),
  );

/** Applies retention to `project`'s backups, or every project's, returning what it deleted. */
export const pruneBackups = (dir: string, project: string | undefined, now: number) =>
  eachProject(dir, project, (name) =>
    Effect.map(prune(paths(dir).backups(name), now), withProject(name)),
  );

/** One project's periodic check: the backup it took, if one was due, or why it failed. */
export type PeriodicResult =
  | { readonly project: string; readonly created: BackupFile | undefined }
  | { readonly project: string; readonly error: BackupError };

/**
 * The periodic policy over every project: a backup of each project whose
 * newest periodic one is older than two hours, then retention. A project's
 * failure, naming the project, is its result, and the other projects are still
 * checked. Fails only when the projects can't be listed.
 */
export const periodicBackups = (
  dir: string,
  now: number,
): Effect.Effect<ReadonlyArray<PeriodicResult>, StoreError> =>
  Effect.flatMap(listProjects(dir), (projects) =>
    Effect.forEach(projects, (project) =>
      runPeriodic(paths(dir).database(project), paths(dir).backups(project), now).pipe(
        Effect.match({
          onSuccess: (created): PeriodicResult => ({ project, created }),
          onFailure: (error): PeriodicResult => ({
            project,
            error: new BackupError({
              message: `periodic backup of ${project}: ${error.message}`,
              cause: error,
            }),
          }),
        }),
      ),
    ),
  );
