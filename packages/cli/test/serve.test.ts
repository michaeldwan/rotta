import { existsSync } from "node:fs";
import { chmod, mkdir, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { assert, describe, it } from "vitest";
import {
  freePort,
  listen,
  onCleanup,
  spawnCli,
  tempDir as makeTempDir,
  waitForServer,
} from "./processes.ts";

const tempDir = () => makeTempDir("things-serve-");

const run = (args: ReadonlyArray<string>, port: number) =>
  spawnCli(args, { env: { THINGS_WEB_PORT: String(port) } });

const startServer = async (dir: string, port: number) => {
  const server = run(["serve", "--dir", dir], port);
  await waitForServer(server, dir);
  return server;
};

describe("things serve", () => {
  it("refuses to start without --dir when run from a checkout", async () => {
    const server = run(["serve"], await freePort());
    assert.strictEqual(await server.exited, 1);
    assert.include(server.stderr(), "--dir");
  });

  it("refuses a second server on the same directory", async () => {
    const dir = await tempDir();
    await startServer(dir, await freePort());
    const second = run(["serve", "--dir", dir], await freePort());
    assert.strictEqual(await second.exited, 1);
    assert.include(second.stderr(), "already serves");
  });

  it("refuses a port another process holds, naming it", async () => {
    const held = await listen();
    onCleanup(held.close);
    const server = run(["serve", "--dir", await tempDir()], held.port);
    assert.strictEqual(await server.exited, 1);
    assert.include(server.stderr(), `port ${held.port}`);
    assert.include(server.stderr(), "THINGS_WEB_PORT");
  });

  for (const [name, config, error] of [
    ["a config.json that isn't JSON", "{bad", "parse"],
    ["a config.json key of the wrong type", '{"owner": 5}', '["owner"]'],
    ["a harness entry of the wrong shape", '{"harness": {"pi": {"models": "large"}}}', "harness"],
    ["an empty summaries command", '{"summaries": {"command": []}}', "summaries"],
  ] as const) {
    it(`refuses to start on ${name}`, async () => {
      const dir = await tempDir();
      await writeFile(join(dir, "config.json"), config);
      const server = run(["serve", "--dir", dir], await freePort());
      assert.strictEqual(await server.exited, 1);
      assert.include(server.stderr(), "config.json");
      assert.include(server.stderr(), error);
      assert.isFalse(existsSync(join(dir, "server.lock")));
    });
  }

  it("backs up each project when it starts", async () => {
    const dir = await tempDir();
    await mkdir(join(dir, "projects"));
    await writeFile(join(dir, "projects", "alpha.db"), "");
    await writeFile(join(dir, "projects", "beta.db"), "");
    const server = await startServer(dir, await freePort());
    for (const project of ["alpha", "beta"]) {
      const files = await readdir(join(dir, "backups", project));
      assert.lengthOf(files, 1);
      assert.match(files[0] ?? "", /^things-\d{8}T\d{6}Z-periodic\.db$/);
      assert.include(server.stderr(), `backed up ${project}`);
    }
  });

  it("reports each project's backups at /_/status", async () => {
    const dir = await tempDir();
    await mkdir(join(dir, "projects"));
    await writeFile(join(dir, "projects", "alpha.db"), "");
    const port = await freePort();
    await startServer(dir, port);
    const response = await fetch(`http://127.0.0.1:${port}/_/status`);
    assert.strictEqual(response.status, 200);
    const body = (await response.json()) as {
      version: string;
      backups: Array<Record<string, unknown>>;
    };
    assert.deepStrictEqual(
      body.backups.map(({ project, error, stale }) => ({ project, error, stale })),
      [{ project: "alpha", error: undefined, stale: false }],
    );
    assert.isString(body.backups[0]?.["checked_at"]);
    assert.isString(body.backups[0]?.["newest_backup_at"]);
  });

  it("refuses to start when a project's backup fails", async () => {
    const dir = await tempDir();
    await mkdir(join(dir, "projects"));
    await writeFile(join(dir, "projects", "alpha.db"), "");
    await mkdir(join(dir, "backups", "alpha"), { recursive: true });
    await chmod(join(dir, "backups", "alpha"), 0o500);
    onCleanup(() => chmod(join(dir, "backups", "alpha"), 0o700));
    const server = run(["serve", "--dir", dir], await freePort());
    assert.strictEqual(await server.exited, 1);
    assert.include(server.stderr(), "periodic backup of alpha");
    assert.isFalse(existsSync(join(dir, "server.lock")));
  });

  it("stops cleanly on SIGTERM and removes its lock", async () => {
    const dir = await tempDir();
    const server = await startServer(dir, await freePort());
    server.child.kill("SIGTERM");
    assert.strictEqual(await server.exited, 0);
    assert.isFalse(existsSync(join(dir, "server.lock")));
  });
});
