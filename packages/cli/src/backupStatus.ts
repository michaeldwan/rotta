// What `things serve` knows about each project's periodic backups, for
// `/_/status` and the dashboard's warning: the outcome of its latest check of
// each project, and the newest backup on disk.
import type { BackupStatus } from "@things/core/dashboard";
import { Backups, type StoreError } from "@things/server";
import { Effect, Layer } from "effect";
import { interval, list } from "./backup.ts";
import { listProjects, paths } from "./StoreDirectory.ts";
import { type PeriodicResult, periodicBackups } from "./storeBackups.ts";

/** A backup is stale when the newest is older than this. */
export const staleAfter = 2 * interval;

/** Runs the periodic checks and remembers each project's latest outcome. */
export const makeBackupMonitor = (dir: string) => {
  const checks = new Map<string, { readonly at: number; readonly error: string | undefined }>();

  /** Checks every project (periodicBackups), recording each one's outcome. */
  const check = (now: number): Effect.Effect<ReadonlyArray<PeriodicResult>, StoreError> =>
    Effect.tap(periodicBackups(dir, now), (results) =>
      Effect.sync(() => {
        for (const result of results) {
          checks.set(result.project, {
            at: now,
            error: "error" in result ? result.error.message : undefined,
          });
        }
      }),
    );

  /**
   * Each project's backup state at `now`. A project with no backup is stale
   * only once a check has run on it, so one created since the last check isn't
   * reported until the next.
   */
  const status = (now: number): Effect.Effect<ReadonlyArray<BackupStatus>, StoreError> =>
    Effect.flatMap(listProjects(dir), (projects) =>
      Effect.forEach(projects, (project) =>
        list(paths(dir).backups(project)).pipe(
          Effect.match({
            onSuccess: (files) => ({ newest: files[0], listError: undefined }),
            onFailure: (error) => ({ newest: undefined, listError: error.message }),
          }),
          Effect.map(({ newest, listError }): BackupStatus => {
            const checked = checks.get(project);
            const newestAt = newest === undefined ? undefined : Date.parse(newest.created_at);
            const error = checked?.error ?? listError;
            return {
              project,
              ...(checked === undefined ? {} : { checked_at: new Date(checked.at).toISOString() }),
              ...(error === undefined ? {} : { error }),
              ...(newestAt === undefined
                ? {}
                : { newest_backup_at: new Date(newestAt).toISOString() }),
              stale: newestAt === undefined ? checked !== undefined : now - newestAt > staleAfter,
            };
          }),
        ),
      ),
    );

  /** `Backups` for the app, reporting the state at the time of each request. */
  const layer = Layer.succeed(Backups, {
    status: Effect.suspend(() => status(Date.now())),
  });

  return { check, status, layer };
};

/** A failed check's messages, one per project, or `undefined` when every project passed. */
export const failures = (results: ReadonlyArray<PeriodicResult>): string | undefined => {
  const messages = results.flatMap((result) => ("error" in result ? [result.error.message] : []));
  return messages.length === 0 ? undefined : messages.join("; ");
};
