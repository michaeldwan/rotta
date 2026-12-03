import { beforeAll, describe, expect, test } from "vitest";
import { createClient } from "./client.js";
import { hostedUser } from "./hosted.js";
import { startServer, type TestServer } from "./launcher.js";

const post = (body: unknown) => ({
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify(body),
});

async function json<T>(response: Pick<Response, "ok" | "status" | "text" | "json">): Promise<T> {
  if (!response.ok) throw new Error(`HTTP ${response.status}: ${await response.text()}`);
  return (await response.json()) as T;
}

interface Snapshot {
  migrations: unknown[];
  tables: Record<string, { columns: string[]; rows: unknown[][] }>;
}

describe("hosted backups", { timeout: 30_000 }, () => {
  let server: TestServer;
  const project = "team/first";
  const other = "team/second";

  beforeAll(async () => {
    server = await startServer({ project, otherProjects: [other], backupOperator: true });
  });

  const exportProject = async (name: string) =>
    json<{ snapshot: Snapshot; state: string }>(
      await fetch(new URL(`/_/export?project=${encodeURIComponent(name)}`, server.url)),
    );

  test("a failed project leaves the other backups restorable through the operator binding", async () => {
    const client = createClient(server.url, project);
    const thing = await client.tool<{ id: number }>("create", {
      title: "saved rows",
      properties: { key: "value" },
    });
    await client.tool("add_comment", { id: thing.id, body: "saved comment" });
    await createClient(server.url, other).tool("create", { title: "another project" });
    const before = await exportProject(project);
    const otherBefore = await exportProject(other);

    const worker = server.runtime.getWorker();
    // The orphan sorts first and names a Project object with no database.
    const directory = await worker.getDurableObjectStorage("Directory", { name: "directory" });
    await directory.exec("INSERT INTO projects (name, created_at) VALUES ('aaa-broken', 0)");
    await directory.exec(
      "INSERT INTO aliases SELECT 'saved-alias', id, 0 FROM projects WHERE name = ?",
      project,
    );

    const time = new Date("2026-11-30T03:00:00.000Z");
    const schedule = await worker.scheduled({ cron: "0 3 * * *", scheduledTime: time });
    expect(schedule.outcome).toBe("exception");

    const { BACKUPS } = await worker.getEnv<{
      BACKUPS: {
        list(): Promise<{ objects: Array<{ key: string }> }>;
        get(key: string): Promise<{ json(): Promise<Snapshot> } | null>;
      };
    }>();
    const snapshot = async (key: string) => {
      const object = await BACKUPS.get(key);
      if (object === null) throw new Error(`Missing backup ${key}`);
      return object.json();
    };
    const file = `${time.toISOString()}-scheduled.json`;
    const key = `backups/projects/${encodeURIComponent(project)}/${file}`;
    const otherKey = `backups/projects/${encodeURIComponent(other)}/${file}`;
    const directoryKey = `backups/directory/${file}`;
    expect((await BACKUPS.list()).objects.map(({ key }) => key).sort()).toEqual(
      [directoryKey, key, otherKey].sort(),
    );
    expect(await snapshot(key)).toEqual(before.snapshot);
    expect(await snapshot(otherKey)).toEqual(otherBefore.snapshot);
    const { tables } = await snapshot(directoryKey);
    expect(tables["users"]!.rows.some((row) => row.includes(hostedUser))).toBe(true);
    expect(tables["projects"]!.rows.some((row) => row.includes(project))).toBe(true);
    expect(tables["aliases"]!.rows.some((row) => row.includes("saved-alias"))).toBe(true);

    await client.tool("create", { title: "created after backup" });
    const replaced = await exportProject(project);
    expect(replaced.snapshot).not.toEqual(before.snapshot);
    expect((await fetch(new URL("/_/restore", server.url), post({ project, key }))).status).toBe(
      404,
    );

    const result = await json<{ saved: string }>(
      await server.runtime.getWorker("backup-operator").fetch("/", post({ project, key })),
    );
    expect(await snapshot(result.saved)).toEqual(replaced.snapshot);
    expect(await exportProject(project)).toEqual(before);
    expect(await exportProject(other)).toEqual(otherBefore);
  });
});
