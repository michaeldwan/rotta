import { createHash } from "node:crypto";
import type { Snapshot } from "@things/core";
import { Effect } from "effect";

const prefix = "backups/";
const retention = 30 * 24 * 60 * 60 * 1000;

export const directoryBackupPrefix = `${prefix}directory/`;
export const projectBackupPrefix = (project: string) => {
  const encoded = encodeURIComponent(project);
  // Leave room in R2's 1,024-byte key for the prefix and longest recovery suffix.
  const label =
    encoded.length <= 900
      ? encoded
      : `${encoded.slice(0, 800)}~${createHash("sha256").update(project).digest("hex")}`;
  return `${prefix}projects/${label}/`;
};

export const scheduledBackupKey = (scope: string, time: number) =>
  `${scope}${new Date(time).toISOString()}-scheduled.json`;

export const recoveryBackupKey = (scope: string, reason: "premigrate" | "prerestore") =>
  `${scope}${new Date().toISOString()}-${reason}-${crypto.randomUUID()}.json`;

const putBackup = (bucket: R2Bucket, key: string, snapshot: Snapshot) =>
  bucket.put(key, JSON.stringify(snapshot), {
    httpMetadata: { contentType: "application/json" },
    onlyIf: { etagDoesNotMatch: "*" },
  });

/** A duplicate Cron delivery preserves the first snapshot for that time. */
export const saveScheduledBackup = async (
  bucket: R2Bucket,
  scope: string,
  time: number,
  snapshot: Snapshot,
) => {
  await putBackup(bucket, scheduledBackupKey(scope, time), snapshot);
};

export const saveBackup = async (bucket: R2Bucket, key: string, snapshot: Snapshot) => {
  if ((await putBackup(bucket, key, snapshot)) === null) {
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
