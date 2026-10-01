import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { afterEach, assert, describe, it } from "vitest";

const main = fileURLToPath(new URL("../src/main.ts", import.meta.url));
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const tempDir = async () => {
  const dir = await mkdtemp(join(tmpdir(), "things-serve-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
};

const listen = async (port = 0) => {
  const server: Server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no port");
  return {
    port: address.port,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
};

const freePort = async () => {
  const held = await listen();
  await held.close();
  return held.port;
};

const run = (args: ReadonlyArray<string>, port: number) => {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith("THINGS_")),
  );
  const child = spawn(process.execPath, [main, ...args], {
    env: { ...env, THINGS_WEB_PORT: String(port) },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
  const exited = new Promise<number | null>((resolve) => child.once("close", resolve));
  return { child, exited, stderr: () => stderr };
};

const startServer = async (dir: string, port: number) => {
  const server = run(["serve", "--dir", dir], port);
  cleanups.push(async () => {
    server.child.kill("SIGKILL");
    await server.exited;
  });
  const lock = join(dir, "server.lock");
  for (let i = 0; i < 400; i++) {
    if (existsSync(lock)) {
      const info = JSON.parse(await readFile(lock, "utf8")) as { pid: number; port: number };
      if (info.pid === server.child.pid) return server;
    }
    await delay(25);
  }
  throw new Error(`the server didn't start:\n${server.stderr()}`);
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
    cleanups.push(held.close);
    const server = run(["serve", "--dir", await tempDir()], held.port);
    assert.strictEqual(await server.exited, 1);
    assert.include(server.stderr(), `port ${held.port}`);
    assert.include(server.stderr(), "THINGS_WEB_PORT");
  });

  for (const [name, config, error] of [
    ["a config.json that isn't JSON", "{bad", "parse"],
    ["a config.json key of the wrong type", '{"owner": 5}', '["owner"]'],
    ["a harness entry of the wrong shape", '{"harness": {"pi": {"models": "large"}}}', "harness"],
    ["an owner that isn't a path segment", '{"owner": "a/b"}', "owner"],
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
    cleanups.push(() => chmod(join(dir, "backups", "alpha"), 0o700));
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
