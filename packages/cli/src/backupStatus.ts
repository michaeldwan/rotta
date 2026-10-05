// What `things serve` knows about the periodic backups of each project and of
// the directory, `directory.db`, for `/_/status` and the dashboard's warning:
// the outcome of its latest check of each, and the newest backup on disk.
import type { BackupStatus } from "@things/core/dashboard";
import { Backups, type StoreError } from "@things/server";
import { Effect, Layer } from "effect";
import { existsSync } from "node:fs";
import { interval, list } from "./backup.ts";
import { listProjects, paths } from "./StoreDirectory.ts";
import { type PeriodicResult, periodicBackups } from "./storeBackups.ts";

/** A backup is stale when the newest is older than this. */
export const staleAfter = 2 * interval;

type Check = { readonly at: number; readonly error: string | undefined };

/** Runs the periodic checks and remembers the latest outcome for each project and the directory. */
export const makeBackupMonitor = (dir: string) => {
  const checks = new Map<string, Check>();
  let directoryCheck: Check | undefined;

  /** Checks every project and the directory (periodicBackups), recording each outcome. */
  const check = (now: number): Effect.Effect<ReadonlyArray<PeriodicResult>, StoreError> =>
    Effect.tap(periodicBackups(dir, now), (results) =>
      Effect.sync(() => {
        for (const result of results) {
          const checked = { at: now, error: "error" in result ? result.error.message : undefined };
          if ("project" in result) checks.set(result.project, checked);
          else directoryCheck = checked;
        }
      }),
    );

  /**
   * The state of the backups in `backups`, given the latest check of them. A
   * database with no backup is stale only once a check has run on it, so one
   * created since the last check isn't reported until the next.
   */
  const state = (backups: string, checked: Check | undefined, now: number) =>
    list(backups).pipe(
      Effect.match({
        onSuccess: (files) => ({ newest: files[0], listError: undefined }),
        onFailure: (error) => ({ newest: undefined, listError: error.message }),
      }),
      Effect.map(({ newest, listError }) => {
        const newestAt = newest === undefined ? undefined : Date.parse(newest.created_at);
        const error = checked?.error ?? listError;
        return {
          ...(checked === undefined ? {} : { checked_at: new Date(checked.at).toISOString() }),
          ...(error === undefined ? {} : { error }),
          ...(newestAt === undefined ? {} : { newest_backup_at: new Date(newestAt).toISOString() }),
          stale: newestAt === undefined ? checked !== undefined : now - newestAt > staleAfter,
        };
      }),
    );

  /**
   * The backup state at `now` of each project, then of the directory when the
   * store has one or a check has run on it.
   */
  const status = (now: number): Effect.Effect<ReadonlyArray<BackupStatus>, StoreError> =>
    Effect.gen(function* () {
      const projects = yield* listProjects(dir);
      const result: Array<BackupStatus> = yield* Effect.forEach(projects, (project) =>
        Effect.map(
          state(paths(dir).backups(project), checks.get(project), now),
          (backups): BackupStatus => ({ project, ...backups }),
        ),
      );
      if (directoryCheck !== undefined || existsSync(paths(dir).directory)) {
        const backups = yield* state(paths(dir).directoryBackups, directoryCheck, now);
        result.push({ directory: true, ...backups });
      }
      return result;
    });

  /** `Backups` for the app, reporting the state at the time of each request. */
  const layer = Layer.succeed(Backups, {
    status: Effect.suspend(() => status(Date.now())),
  });

  return { check, status, layer };
};

/**
 * A failed check's messages, one per project or directory that failed, or
 * `undefined` when every one passed.
 */
export const failures = (results: ReadonlyArray<PeriodicResult>): string | undefined => {
  const messages = results.flatMap((result) => ("error" in result ? [result.error.message] : []));
  return messages.length === 0 ? undefined : messages.join("; ");
};
