import type { Snapshot } from "@things/core";
import { Effect } from "effect";

const prefix = "backups/";
const retention = 30 * 24 * 60 * 60 * 1000;

export const directoryBackupPrefix = `${prefix}directory/`;
export const projectBackupPrefix = (project: string) =>
  `${prefix}projects/${encodeURIComponent(project)}/`;

export const scheduledBackupKey = (scope: string, time: number) =>
  `${scope}${new Date(time).toISOString()}-scheduled.json`;

export const recoveryBackupKey = (scope: string, reason: "premigrate" | "prerestore") =>
  `${scope}${new Date().toISOString()}-${reason}-${crypto.randomUUID()}.json`;

export const saveBackup = async (bucket: R2Bucket, key: string, snapshot: Snapshot) => {
  const written = await bucket.put(key, JSON.stringify(snapshot), {
    httpMetadata: { contentType: "application/json" },
    onlyIf: { etagDoesNotMatch: "*" },
  });
  // A duplicate Cron delivery preserves the first snapshot for that time.
  if (written === null && !key.endsWith("-scheduled.json")) {
    throw new Error(`backup key already exists: ${key}`);
  }
};

export const beforeMigrating = <E, R>(
  bucket: R2Bucket,
  scope: string,
  read: Effect.Effect<Snapshot, E, R>,
) =>
  Effect.flatMap(read, (snapshot) =>
    snapshot.migrations.length === 0
      ? Effect.void
      : Effect.tryPromise({
          try: () => saveBackup(bucket, recoveryBackupKey(scope, "premigrate"), snapshot),
          catch: (cause) =>
            new Error(`pre-migration backup for ${scope}: ${String(cause)}`, { cause }),
        }),
  );

export const pruneBackups = async (bucket: R2Bucket, now: number) => {
  const cutoff = now - retention;
  let cursor: string | undefined;
  do {
    const page: R2Objects = await bucket.list({
      prefix,
      ...(cursor === undefined ? {} : { cursor }),
    });
    const expired = page.objects.filter((object) => object.uploaded.getTime() <= cutoff);
    if (expired.length > 0) await bucket.delete(expired.map((object) => object.key));
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor !== undefined);
};
