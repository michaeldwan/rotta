// Backups across a store directory: `backups/<project>/` for each project, `<project>`
// its file name (`projectFileName`), and `backups/@directory/` for the directory,
// `directory.db`. With no project named, each operation takes in the directory too.
import { projectNameError } from "@things/core";
import { StoreError } from "@things/server";
import { Effect } from "effect";
import { existsSync, readdirSync } from "node:fs";
import { BackupError, type BackupFile, create, list, prune } from "./backup.ts";
import { listProjects, paths, projectFromFileName } from "./StoreDirectory.ts";

/** A backup and the project it belongs to. */
export type ProjectBackup = { readonly project: string } & BackupFile;

/** A backup of the store's directory, `directory.db`. */
export type DirectoryBackup = { readonly directory: true } & BackupFile;

/** A backup in the store: a project's or the directory's. */
export type StoreBackup = ProjectBackup | DirectoryBackup;

const withProject = (project: string) => (files: ReadonlyArray<BackupFile>) =>
  files.map((file): ProjectBackup => ({ project, ...file }));

const ofDirectory = (files: ReadonlyArray<BackupFile>) =>
  files.map((file): DirectoryBackup => ({ directory: true, ...file }));

/** Whether the store has a directory to back up. */
const hasDirectory = (dir: string) => existsSync(paths(dir).directory);

const refuseName = (project: string) => {
  const invalid = projectNameError(project);
  return invalid === undefined ? Effect.void : Effect.fail(new StoreError({ message: invalid }));
};

/**
 * The projects with a backups directory, by name and sorted: the directories
 * under `backups/` whose names map back to a usable project name. A project
 * whose database is gone still has its backups listed and pruned.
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
 * A manual backup of `project`, or of every project and the directory when
 * it's omitted, each followed by retention.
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
    const created: Array<StoreBackup> = [];
    for (const name of projects) {
      const backups = paths(dir).backups(name);
      const file = yield* create(paths(dir).database(name), backups, "manual", now);
      yield* prune(backups, now);
      created.push({ project: name, ...file });
    }
    if (project === undefined && hasDirectory(dir)) {
      const backups = paths(dir).directoryBackups;
      const file = yield* create(paths(dir).directory, backups, "manual", now);
      yield* prune(backups, now);
      created.push({ directory: true, ...file });
    }
    return created;
  });

/**
 * `run` over `project`'s backups, or over every project's and then the
 * directory's (`directory`) when it's omitted.
 */
const eachBackups = <A>(
  dir: string,
  project: string | undefined,
  run: (project: string) => Effect.Effect<ReadonlyArray<A>, BackupError>,
  directory: Effect.Effect<ReadonlyArray<A>, BackupError>,
) =>
  Effect.gen(function* () {
    if (project !== undefined) yield* refuseName(project);
    const projects = project === undefined ? yield* projectsWithBackups(dir) : [project];
    const results: Array<A> = [];
    for (const name of projects) results.push(...(yield* run(name)));
    if (project === undefined) results.push(...(yield* directory));
    return results;
  });

/**
 * The backups of `project`, or of every project and the directory, newest
 * first within each. Doesn't open any database, so it works when one is
 * corrupt.
 */
export const listBackups = (
  dir: string,
  project: string | undefined,
): Effect.Effect<ReadonlyArray<StoreBackup>, BackupError | StoreError> =>
  eachBackups<StoreBackup>(
    dir,
    project,
    (name) => Effect.map(list(paths(dir).backups(name)), withProject(name)),
    Effect.map(list(paths(dir).directoryBackups), ofDirectory),
  );

/**
 * Applies retention to `project`'s backups, or every project's and the
 * directory's, returning what it deleted.
 */
export const pruneBackups = (
  dir: string,
  project: string | undefined,
  now: number,
): Effect.Effect<ReadonlyArray<StoreBackup>, BackupError | StoreError> =>
  eachBackups<StoreBackup>(
    dir,
    project,
    (name) => Effect.map(prune(paths(dir).backups(name), now), withProject(name)),
    Effect.map(prune(paths(dir).directoryBackups, now), ofDirectory),
  );
