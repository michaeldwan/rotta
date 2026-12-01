import { beforeAll, describe, expect, test } from "vitest";
import { createClient } from "./client.js";
import { hosted, hostedUser } from "./hosted.js";
import { startServer, type TestServer } from "./launcher.js";

const post = (body: unknown): RequestInit => ({
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify(body),
});

async function json<T>(url: URL, init?: RequestInit): Promise<T> {
  const response = await fetch(url, init);
  if (!response.ok) throw new Error(`${url.pathname}: ${response.status} ${await response.text()}`);
  return (await response.json()) as T;
}

interface Snapshot {
  migrations: unknown[];
  tables: Record<string, { columns: string[]; rows: unknown[][] }>;
}

describe.skipIf(!hosted)("hosted backups", { timeout: 30_000 }, () => {
  let server: TestServer;
  const project = "team/first";
  const other = "team/second";

  beforeAll(async () => {
    server = await startServer({ project, otherProjects: [other], backupOperator: true });
  });

  const explorer = async <T>(path: string, init?: RequestInit): Promise<T> =>
    (await json<{ result: T }>(new URL(`/cdn-cgi/local/explorer/api${path}`, server.url), init))
      .result;
  const exportProject = (name: string) =>
    json<{ snapshot: Snapshot; state: string }>(
      new URL(`/_/export?project=${encodeURIComponent(name)}`, server.url),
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

    // Local Explorer edits only this test's scratch Directory. The orphan
    // sorts first and names a Project object with no database.
    const namespaces = await explorer<Array<{ id: string; class: string }>>(
      "/workers/durable_objects/namespaces",
    );
    const directory = namespaces.find((namespace) => namespace.class === "Directory");
    if (directory === undefined) throw new Error("local Directory namespace missing");
    await explorer(
      `/workers/durable_objects/namespaces/${directory.id}/query`,
      post({
        durable_object_name: "directory",
        queries: [
          { sql: "INSERT INTO projects (name, created_at) VALUES ('aaa-broken', 0)" },
          {
            sql: "INSERT INTO aliases SELECT 'saved-alias', id, 0 FROM projects WHERE name = ?",
            params: [project],
          },
        ],
      }),
    );

    const { buckets } = await explorer<{ buckets: Array<{ name: string }> }>("/r2/buckets");
    expect(buckets.map(({ name }) => name)).toContain("BACKUPS");
    const cron = "0 3 * * *";
    const time = new Date("2026-11-30T03:00:00.000Z");
    const schedule = await explorer<{ outcome: string }>(
      "/local/scheduled?worker=things",
      post({ cron, scheduled_time: time.getTime() }),
    );
    expect(schedule.outcome).toBe("exception");

    const objects = "/r2/buckets/BACKUPS/objects";
    const snapshot = (key: string) =>
      json<Snapshot>(
        new URL(`/cdn-cgi/local/explorer/api${objects}/${encodeURIComponent(key)}`, server.url),
      );
    const file = `${time.toISOString()}-scheduled.json`;
    const key = `backups/projects/${encodeURIComponent(project)}/${file}`;
    const otherKey = `backups/projects/${encodeURIComponent(other)}/${file}`;
    const directoryKey = `backups/directory/${file}`;
    expect((await explorer<Array<{ key: string }>>(objects)).map(({ key }) => key).sort()).toEqual(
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

    if (server.operatorUrl === undefined) throw new Error("local backup operator missing");
    const result = await json<{ saved: string }>(
      new URL(server.operatorUrl),
      post({ project, key }),
    );
    expect(await snapshot(result.saved)).toEqual(replaced.snapshot);
    expect(await exportProject(project)).toEqual(before);
    expect(await exportProject(other)).toEqual(otherBefore);
  });
});
