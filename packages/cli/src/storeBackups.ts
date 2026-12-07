// A project's backups in a store directory: `backups/<project>/`, `<project>`
// its file name (`projectFileName`).
import { projectNameError } from "@rotta/core";
import { StoreError } from "@rotta/server";
import { Effect, type FileSystem, type Path } from "effect";
import { type BackupError, type BackupFile, create, prune } from "./backup.ts";
import { exists } from "./exists.ts";
import { paths } from "./StoreDirectory.ts";

/**
 * A manual backup of `project`'s database into its backups directory,
 * followed by retention there. Refuses a name that isn't a usable project
 * name and a project with no database.
 */
export const createBackup = (
  dir: string,
  project: string,
  now: number,
): Effect.Effect<BackupFile, BackupError | StoreError, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const invalid = projectNameError(project);
    if (invalid !== undefined) return yield* new StoreError({ message: invalid });
    const store = yield* paths(dir);
    if (!(yield* exists(store.database(project)))) {
      return yield* new StoreError({ message: `no project ${project} in ${dir}` });
    }
    const backups = store.backups(project);
    const file = yield* create(store.database(project), backups, "manual", now);
    yield* prune(backups, now);
    return file;
  });
