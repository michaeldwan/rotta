// A project's backups in a store directory: `backups/<project>/`, `<project>`
// its file name (`projectFileName`).
import { projectNameError } from "@things/core";
import { StoreError } from "@things/server";
import { Effect } from "effect";
import { existsSync } from "node:fs";
import { type BackupError, type BackupFile, create, prune } from "./backup.ts";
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
): Effect.Effect<BackupFile, BackupError | StoreError> =>
  Effect.gen(function* () {
    const invalid = projectNameError(project);
    if (invalid !== undefined) return yield* new StoreError({ message: invalid });
    if (!existsSync(paths(dir).database(project))) {
      return yield* new StoreError({ message: `no project ${project} in ${dir}` });
    }
    const backups = paths(dir).backups(project);
    const file = yield* create(paths(dir).database(project), backups, "manual", now);
    yield* prune(backups, now);
    return file;
  });
