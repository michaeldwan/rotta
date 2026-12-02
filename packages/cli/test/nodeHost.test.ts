import { mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { get } from "node:http";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { assert, expect, it } from "vitest";
import { runCli, spawnNode, tempDir, waitForServer } from "./processes.ts";

const cliPackage = fileURLToPath(new URL("..", import.meta.url));

const deployment = async () => {
  const cwd = await tempDir("things-node-app-");
  const modules = join(cwd, "node_modules");
  await Promise.all([
    mkdir(join(modules, "@michaeldwan"), { recursive: true }),
    mkdir(join(modules, "@effect"), { recursive: true }),
  ]);
  await Promise.all([
    symlink(cliPackage, join(modules, "@michaeldwan", "things"), "dir"),
    symlink(
      join(cliPackage, "node_modules", "@effect", "platform-node"),
      join(modules, "@effect", "platform-node"),
      "dir",
    ),
    symlink(join(cliPackage, "node_modules", "effect"), join(modules, "effect"), "dir"),
  ]);
  const dir = join(cwd, "data");
  await mkdir(dir);
  await writeFile(join(dir, "config.json"), JSON.stringify({ owner: "store-owner" }));
  await writeFile(
    join(cwd, "app.ts"),
    `
import { NodeRuntime } from "@effect/platform-node";
import { noAuth, serve, sqlite, type AuthMiddleware } from "@michaeldwan/things";
import { Effect } from "effect";
import { HttpServerResponse } from "effect/http";

const auth: AuthMiddleware = {
  authenticate: (request) => Effect.sync(() => {
    if (request.headers["x-test-refused"]) throw new Error("guard ran after auth");
    if ("source" in request || "json" in request) throw new Error("auth got the request body");
    switch (request.headers.authorization) {
      case "Bearer first": return { user: "ann" };
      case "Bearer second": return { user: "bob" };
      default: return { response: HttpServerResponse.text("credentials required", { status: 401 }) };
    }
  }),
};

NodeRuntime.runMain(serve({
  store: sqlite("./data"),
  auth: process.env.TEST_AUTH === "required" ? auth : noAuth({ user: "ann" }),
  port: 0,
  ...(process.env.TEST_HOST ? { host: process.env.TEST_HOST } : {}),
  ...(process.env.TEST_ALLOWED_HOST ? { allowedHosts: [process.env.TEST_ALLOWED_HOST] } : {}),
}).pipe(Effect.tapError((error) => Effect.sync(() => process.stderr.write(error.message)))));
`,
  );
  const start = (env: Record<string, string> = {}) => spawnNode(["app.ts"], { cwd, env });
  const ready = async (server: ReturnType<typeof start>) => {
    await waitForServer(server, dir);
    return JSON.parse(await readFile(join(dir, "server.lock"), "utf8")) as {
      port: number;
      host?: string;
    };
  };
  return { dir, start, ready };
};

// Node's fetch supplies Host from the URL. Use the HTTP client to send our own.
const versionForHost = (port: number, host: string, guardMustRefuse = false) =>
  new Promise<{ status: number | undefined; body: string }>((resolve, reject) => {
    const headers = { host, ...(guardMustRefuse ? { "x-test-refused": "true" } : {}) };
    get({ host: "127.0.0.1", port, path: "/_/version", headers }, (response) => {
      response.setEncoding("utf8");
      let body = "";
      response.on("data", (part: string) => (body += part));
      response.on("end", () => resolve({ status: response.statusCode, body }));
      response.on("error", reject);
    }).on("error", reject);
  });

it("serves a linked app on loopback and records the authenticated user for MCP and dashboard writes", async () => {
  const app = await deployment();
  const server = app.start({ TEST_AUTH: "required" });
  const { port } = await app.ready(server);
  const origin = `http://127.0.0.1:${port}`;
  const getVersion = (headers?: Record<string, string>) =>
    fetch(`${origin}/_/version`, { headers: { ...headers } });

  assert.strictEqual((await getVersion()).status, 401);
  assert.strictEqual((await getVersion({ authorization: "Bearer first" })).status, 200);
  const badHost = await versionForHost(port, "outside.example", true);
  assert.strictEqual(badHost.status, 403);
  assert.propertyVal(JSON.parse(badHost.body), "code", "forbidden_host");

  const crossOrigin = await fetch(`${origin}/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "sec-fetch-site": "cross-site",
      "x-test-refused": "true",
    },
    body: "{}",
  });
  assert.strictEqual(crossOrigin.status, 403);
  assert.propertyVal(await crossOrigin.json(), "code", "cross_origin");

  const created = await fetch(`${origin}/mcp`, {
    method: "POST",
    headers: {
      authorization: "Bearer first",
      "x-things-user": "someone-else",
      "x-things-project": "example",
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2026-07-28",
      "mcp-method": "tools/call",
      "mcp-name": "create",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "create",
        arguments: { title: "Created from the linked app", type: "note" },
        _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientInfo": { name: "app-test", version: "1" },
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    }),
  });
  assert.strictEqual(created.status, 200);
  const envelope = (await created.json()) as {
    result: { structuredContent: { id: number } };
  };
  const { id } = envelope.result.structuredContent;
  const detail = await fetch(`${origin}/example/-/api/things/${id}`, {
    headers: { authorization: "Bearer second" },
  });
  assert.strictEqual(detail.status, 200);
  assert.nestedPropertyVal(await detail.json(), "created_by.user", "ann");

  const updated = await fetch(`${origin}/example/-/api/close`, {
    method: "POST",
    headers: { authorization: "Bearer second", "content-type": "application/json" },
    body: JSON.stringify({ things: [{ id, from: "open" }], status: "done", message: "done" }),
  });
  assert.strictEqual(updated.status, 200);
  assert.nestedPropertyVal(await updated.json(), "items[0].updated_by.user", "bob");

  const [dash, secondExit] = await Promise.all([
    runCli(["dash", "--print", "--dir", app.dir]),
    app.start().exited,
  ]);
  assert.strictEqual(dash.code, 0);
  assert.strictEqual(dash.stdout.trim(), `${origin}/`);
  assert.strictEqual(secondExit, 1);
  assert.include(server.stderr(), `listening on ${origin}`);
  assert.notInclude(server.stderr(), "WARNING: no authentication");

  server.child.kill("SIGTERM");
  assert.strictEqual(await server.exited, 130);
  await expect(readFile(join(app.dir, "server.lock"))).rejects.toMatchObject({ code: "ENOENT" });
});

it("requires allowed hosts off loopback and warns when no authentication is configured", async () => {
  const app = await deployment();
  const missingHosts = app.start({ TEST_HOST: "0.0.0.0" });
  assert.strictEqual(await missingHosts.exited, 1);
  assert.include(missingHosts.stderr(), "requires host and allowedHosts");

  const server = app.start({ TEST_HOST: "0.0.0.0", TEST_ALLOWED_HOST: "things.example" });
  const { port, host } = await app.ready(server);
  assert.strictEqual(host, "0.0.0.0");
  assert.include(
    server.stderr(),
    "Anyone who can reach this address can read, change and delete everything",
  );
  const url = `http://127.0.0.1:${port}/_/version`;
  assert.strictEqual((await fetch(url)).status, 403);
  assert.strictEqual((await versionForHost(port, `things.example:${port}`)).status, 200);
});

it("reclaims a stale lock with a reused pid and lets only one server reserve the store", async () => {
  const app = await deployment();
  await writeFile(
    join(app.dir, "server.lock"),
    JSON.stringify({ pid: process.pid, port: 7720, guarded: true }),
  );
  const dash = await runCli(["dash", "--print", "--dir", app.dir]);
  assert.strictEqual(dash.code, 1);
  const first = app.start();
  const second = app.start();
  const loser = await Promise.race([
    first.exited.then(() => first),
    second.exited.then(() => second),
  ]);
  assert.strictEqual(await loser.exited, 1);
  assert.include(loser.stderr(), "a server already serves");
  const winner = loser === first ? second : first;
  const { port } = await app.ready(winner);

  winner.child.kill("SIGKILL");
  await winner.exited;
  const replacement = app.start();
  await app.ready(replacement);
  assert.isAbove(port, 0);
});
