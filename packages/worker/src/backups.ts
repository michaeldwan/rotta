import { projectNameError } from "@things/core";
import { WorkerEntrypoint } from "cloudflare:workers";
import { Effect } from "effect";
import { directory, hostedDirectory, refused, type Refused } from "./Directory.ts";
import { projectBackupPrefix, pruneBackups } from "./backupStorage.ts";
import type { WorkerEnv } from "./env.ts";
import { projectObject } from "./namespaces.ts";

export const backUp = async (time: number, bucket: R2Bucket): Promise<void> => {
  let failures = 0;
  const attempt = async (scope: string, run: () => Promise<void>) => {
    try {
      await run();
    } catch (error) {
      failures++;
      console.error("backup failed", { scope, error: String(error) });
    }
  };

  await attempt("directory", () => directory().backup(time));
  await attempt("project list", async () => {
    const projects = await Effect.runPromise(hostedDirectory.listProjects);
    for (const { name } of projects) {
      await attempt(name, () => projectObject(name).backup(time));
    }
  });
  await attempt("retention", () => pruneBackups(bucket, Date.now()));
  if (failures > 0) throw new Error(`Backup failed for ${failures} operation(s); see Worker logs`);
};

export const scheduledBackup = (controller: ScheduledController, env: WorkerEnv) =>
  backUp(controller.scheduledTime, env.BACKUPS);

/** Available to an account operator through a named Service binding. */
export class BackupAdmin extends WorkerEntrypoint<WorkerEnv> {
  async restoreProject(
    project: string,
    key: string,
  ): Promise<{ readonly saved: string } | Refused> {
    if (typeof project !== "string" || projectNameError(project) !== undefined) {
      return refused(400, "validation", "provide the canonical project name");
    }
    if (typeof key !== "string" || !key.startsWith(projectBackupPrefix(project))) {
      return refused(400, "validation", "provide a backup key for that project");
    }

    const canonical = await Effect.runPromise(hostedDirectory.resolveProject(project));
    if (canonical !== project) return refused(404, "not_found", `no project named ${project}`);
    return projectObject(project).restoreBackup(key);
  }
}
