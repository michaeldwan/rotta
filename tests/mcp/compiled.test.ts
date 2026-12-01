// What a compiled things does beyond serving MCP, run only against the one
// THINGS_TEST_SERVER names: the dashboard it carries, backups on bun's SQLite,
// a project's rows read and loaded by push and pull, and store defaults.
import { existsSync, readdirSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { createClient } from "./client.js";
import { compiled, startLocalServer, things, type TestServer } from "./launcher.js";
import { tableRows } from "./rows.js";

describe.skipIf(compiled === undefined)("a compiled things", () => {
  let server: TestServer;
  const scratch: string[] = [];
  beforeAll(async () => {
    server = await startLocalServer();
    const client = createClient(server.url, server.project);
    const { id } = await client.tool<{ id: number }>("create", {
      title: "backed up",
      goals: [{ outcome: "it is copied", verification: "compare the rows" }],
    });
    await client.tool("add_comment", { id, body: "and commented on" });
  });
  afterAll(async () => {
    await server?.stop();
    await Promise.all(scratch.map((dir) => rm(dir, { recursive: true, force: true })));
  });

  test("serves the dashboard it carries", async () => {
    const page = await fetch(new URL(`/${server.project}/`, server.url));
    expect(page.status).toBe(200);
    const script = (await page.text()).match(/src="([^"]+\.js)"/)?.[1];
    expect(script).toBeDefined();
    const asset = await fetch(new URL(script!, server.url));
    expect(asset.status).toBe(200);
    expect(asset.headers.get("content-type")).toContain("javascript");
  });

  test("creates, lists and prunes backups", async () => {
    const created = await things(
      ["backup", "create", server.project, "--dir", server.store],
      server.store,
    );
    expect(created.code, created.stderr).toBe(0);
    const backup = JSON.parse(created.stdout.trim().split("\n")[0]!) as { path: string };
    expect(existsSync(backup.path)).toBe(true);

    const listed = await things(
      ["backup", "list", server.project, "--dir", server.store],
      server.store,
    );
    expect(listed.code, listed.stderr).toBe(0);
    expect(listed.stdout).toContain(backup.path);

    const pruned = await things(
      ["backup", "prune", server.project, "--dir", server.store],
      server.store,
    );
    expect(pruned.code, pruned.stderr).toBe(0);
    expect(existsSync(backup.path)).toBe(true);
  });

  // A WAL database's last connection to close removes its -wal and -shm files.
  test("backs up a WAL database without its -wal and -shm files", async () => {
    const store = await mkdtemp(join(tmpdir(), "things-wal-backup-"));
    scratch.push(store);
    await mkdir(join(store, "projects"));
    const database = join(store, "projects", "quiet.db");
    const db = new DatabaseSync(database);
    db.exec("PRAGMA journal_mode = WAL; CREATE TABLE t (a); INSERT INTO t VALUES (1)");
    db.close();
    expect(readdirSync(join(store, "projects"))).toEqual(["quiet.db"]);

    const created = await things(["backup", "create", "quiet", "--dir", store], store);
    expect(created.code, created.stderr).toBe(0);
    const backup = JSON.parse(created.stdout.trim().split("\n")[0]!) as { path: string };
    const copy = new DatabaseSync(backup.path, { readOnly: true });
    expect(copy.prepare("SELECT a FROM t").all()).toEqual([{ a: 1 }]);
    copy.close();
  });

  // A server that keeps what push sends and answers pull with it, in place of
  // the hosted one: on loopback, so nothing signs in.
  test("pushes a project's rows and pulls them into another store unchanged", async () => {
    let kept: unknown;
    const mirror = createServer((request, response) => {
      let body = "";
      request.on("data", (chunk: Buffer) => (body += chunk.toString()));
      request.on("end", () => {
        const sent = request.method === "POST" ? (JSON.parse(body) as { snapshot: unknown }) : {};
        if ("snapshot" in sent) kept = sent.snapshot;
        response
          .writeHead(200, { "content-type": "application/json" })
          .end(JSON.stringify({ project: "copy", imported: {}, state: "kept", snapshot: kept }));
      });
    });
    await new Promise<void>((resolve) => mirror.listen(0, "127.0.0.1", resolve));
    try {
      const address = mirror.address();
      if (address === null || typeof address === "string") throw new Error("no address");
      const origin = `http://127.0.0.1:${address.port}`;
      const pushed = await things(
        ["push", server.project, origin, "--dir", server.store],
        server.store,
      );
      expect(pushed.code, pushed.stderr).toBe(0);

      const other = await mkdtemp(join(tmpdir(), "things-pull-store-"));
      scratch.push(other);
      const pulled = await things(["pull", "copy", origin, "--dir", other], other);
      expect(pulled.code, pulled.stderr).toBe(0);
      const rows = tableRows(join(server.store, "projects", `${server.project}.db`));
      expect(rows["goals"]).toHaveLength(1);
      expect(tableRows(join(other, "projects", "copy.db"))).toEqual(rows);

      // The project the pull made, which nothing has opened since, backs up
      // and pushes: its database is in place complete, with no WAL to find.
      for (const args of [
        ["backup", "create", "copy"],
        ["push", "copy", origin],
      ]) {
        const result = await things([...args, "--dir", other], other);
        expect(result.code, result.stderr).toBe(0);
      }

      // A server already running on a store serves a project pulled into it.
      const beside = await things(
        ["pull", "copy", origin, "--as", "pulled", "--dir", server.store],
        server.store,
      );
      expect(beside.code, beside.stderr).toBe(0);
      const { items } = await createClient(server.url, "pulled").tool<{
        items: { title: string }[];
      }>("list", { fields: ["title"] });
      expect(items.map((thing) => thing.title)).toEqual(["backed up"]);
    } finally {
      await new Promise<void>((resolve) => mirror.close(() => resolve()));
    }
  });

  test("uses THINGS_DIR as the default store only in production", async () => {
    // Serve uses a scratch store, so meta marks it as live only in production.
    const response = await fetch(new URL(`/${server.project}/-/api/meta`, server.url));
    expect(response.status).toBe(200);
    const { store } = (await response.json()) as { store: { live: boolean } };

    const dir = await mkdtemp(join(tmpdir(), "things-compiled-default-"));
    scratch.push(dir);
    const backups = join(dir, "backups", "example");
    await mkdir(backups, { recursive: true });
    const backup = join(backups, "things-20260101T000000Z-manual.db");
    await writeFile(backup, "");

    // With no project argument, list reads only backup files, including when
    // a development build resolves to its checkout's store.
    const result = await things(["backup", "list"], dir, { HOME: dir, THINGS_DIR: dir });
    expect(result.code, result.stderr).toBe(0);
    if (store.live) expect(result.stdout).toContain(backup);
    else expect(result.stdout).not.toContain(backup);
  });
});
