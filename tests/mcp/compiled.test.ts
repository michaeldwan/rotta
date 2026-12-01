// What a compiled things does beyond serving MCP, run only against the one
// THINGS_TEST_SERVER names: the dashboard it carries, backups on bun's SQLite,
// a project's rows read and loaded by push and pull, and store defaults.
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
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

  test("is recognized as an earlier install by install-cli", async () => {
    const bin = await mkdtemp(join(tmpdir(), "things-compiled-install-"));
    scratch.push(bin);
    await copyFile(compiled!, join(bin, "things"));
    // The installer checks the existing binary before the staging path.
    // Occupy staging so this test reaches recognition without recompiling.
    await writeFile(join(bin, "things.new"), "");
    const install = fileURLToPath(new URL("../../scripts/install-cli", import.meta.url));
    const result = spawnSync(install, [bin], { encoding: "utf8" });
    expect(result.status, result.stderr).toBe(1);
    expect(result.stderr).toContain("things.new already exists");
  });

  test("selects the default store for the build mode", async () => {
    const version = await things(["--version"], server.store);
    expect(version.code, version.stderr).toBe(0);
    // A release is production. Set THINGS_TEST_BUILD=production when
    // testing an installer build that has `--production` and a dev version.
    const production =
      process.env["THINGS_TEST_BUILD"] === "production" ||
      !version.stdout.startsWith("things dev ");
    const developmentStore = fileURLToPath(new URL("../../storage/dev", import.meta.url));
    const expectedStore = production ? server.store : developmentStore;
    const env = { HOME: server.store, THINGS_DIR: server.store };

    // Without a project, dash reads only the lock and checks server liveness.
    // Its error names the chosen directory when that store has no server.
    const expected = await things(["dash", "--print", "--dir", expectedStore], server.store, env);
    const result = await things(["dash", "--print"], server.store, env);
    expect(result).toEqual(expected);
  });
});
