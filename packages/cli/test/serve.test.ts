import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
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
  it("refuses to start without --dir under test", async () => {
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

  it("keeps directory.db: registers the owner and existing projects, and registers a project on its first write", async () => {
    const dir = await tempDir();
    await writeFile(join(dir, "config.json"), JSON.stringify({ owner: "tester" }));
    await mkdir(join(dir, "projects"));
    await writeFile(join(dir, "projects", "alpha.db"), "");
    await writeFile(join(dir, "projects", "scratch+demo.db"), "");
    const port = await freePort();
    await startServer(dir, port);

    // Read while the server holds the directory open.
    const directory = () => {
      const db = new DatabaseSync(join(dir, "directory.db"), { readOnly: true });
      try {
        return {
          projects: db.prepare("SELECT name FROM projects ORDER BY name").all(),
          users: db.prepare("SELECT name FROM users ORDER BY name").all(),
        };
      } finally {
        db.close();
      }
    };
    assert.deepStrictEqual(directory(), {
      projects: [{ name: "alpha" }, { name: "scratch/demo" }],
      users: [{ name: "tester" }],
    });
    const response = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: "POST",
      headers: {
        "X-Things-Project": "fresh",
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "MCP-Protocol-Version": "2026-07-28",
        "Mcp-Method": "tools/call",
        "Mcp-Name": "create",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "create",
          arguments: { title: "the first thing", type: "note" },
          _meta: {
            "io.modelcontextprotocol/protocolVersion": "2026-07-28",
            "io.modelcontextprotocol/clientInfo": { name: "serve-test", version: "1" },
            "io.modelcontextprotocol/clientCapabilities": {},
          },
        },
      }),
    });
    assert.strictEqual(response.status, 200);
    assert.isTrue(existsSync(join(dir, "projects", "fresh.db")));
    assert.deepStrictEqual(directory().projects, [
      { name: "alpha" },
      { name: "fresh" },
      { name: "scratch/demo" },
    ]);
  });

  it("stops cleanly on SIGTERM and removes its lock", async () => {
    const dir = await tempDir();
    const server = await startServer(dir, await freePort());
    server.child.kill("SIGTERM");
    assert.strictEqual(await server.exited, 0);
    assert.isFalse(existsSync(join(dir, "server.lock")));
  });
});
