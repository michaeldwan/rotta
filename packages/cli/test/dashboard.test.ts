import { layerApp } from "@things/server";
import { Effect, Layer } from "effect";
import { HttpRouter } from "effect/http";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, assert, beforeEach, describe, it } from "vitest";
import { makeBackupMonitor } from "../src/backupStatus.ts";
import { layerDashboardAssets } from "../src/dashboardAssets.ts";
import { layerPrimeText } from "../src/primeText.ts";
import { layerStoreDirectory } from "../src/StoreDirectory.ts";

// The dashboard's routes through the whole app, in process: a store directory
// with one project, a fake SPA build, and MCP for the writes an agent makes.

type Json = Record<string, any>; // oxlint-disable-line typescript/no-explicit-any

let dir: string;
let handler: (request: Request) => Promise<Response>;
let dispose: () => Promise<void>;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "things-dashboard-"));
  await mkdir(join(dir, "projects"));
  await writeFile(join(dir, "projects", "things.db"), "");
  await writeFile(join(dir, "config.json"), JSON.stringify({ owner: "md" }));
  const dist = join(dir, "dist");
  await mkdir(join(dist, "_", "assets"), { recursive: true });
  await writeFile(join(dist, "index.html"), "<!doctype html><title>things</title>");
  await writeFile(join(dist, "_", "assets", "index-abc.js"), "console.log(1)");
  const app = layerApp({ version: "test", store: { path: dir, live: false } }).pipe(
    Layer.provideMerge(
      Layer.mergeAll(layerStoreDirectory(dir), layerPrimeText, layerDashboardAssets(dist)),
    ),
  );
  const web = HttpRouter.toWebHandler(app, { disableLogger: true });
  handler = (request) => web.handler(request);
  dispose = web.dispose;
});

afterEach(async () => {
  await dispose();
  await rm(dir, { recursive: true, force: true });
});

const get = (path: string, init: RequestInit = {}) =>
  handler(new Request(`http://127.0.0.1${path}`, init));

const getJson = async (path: string, status = 200) => {
  const response = await get(path);
  const body = (await response.json()) as Json;
  assert.strictEqual(response.status, status, JSON.stringify(body));
  return body;
};

const postStatus = (id: number | string, body: unknown) =>
  get(`/md/things/api/things/${id}/status`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

let rpc = 0;
const mcp = async (name: string, args: Json, project = "things") => {
  const response = await get(`/md/${project}/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2026-07-28",
      "mcp-method": "tools/call",
      "mcp-name": name,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: ++rpc,
      method: "tools/call",
      params: {
        name,
        arguments: args,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientInfo": { name: "claude-code", version: "test" },
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    }),
  });
  const envelope = (await response.json()) as Json;
  assert.isUndefined(envelope.error, JSON.stringify(envelope));
  assert.notStrictEqual(envelope.result.isError, true, JSON.stringify(envelope.result));
  return envelope.result.structuredContent as Json;
};

describe("/_/status", () => {
  it("lists no backups on a host that takes none", async () => {
    assert.deepStrictEqual(await getJson("/_/status"), { version: "test", backups: [] });
  });

  it("reports a failing backup, keeps MCP working, and clears it once a backup succeeds", async () => {
    const monitor = makeBackupMonitor(dir);
    const app = layerApp({ version: "test" }).pipe(
      Layer.provideMerge(Layer.mergeAll(layerStoreDirectory(dir), layerPrimeText, monitor.layer)),
    );
    const web = HttpRouter.toWebHandler(app, { disableLogger: true });
    const previous = handler;
    handler = (request) => web.handler(request);
    try {
      const start = Date.now();
      await Effect.runPromise(monitor.check(start));
      const backups = join(dir, "backups", "things");
      await chmod(backups, 0o500);
      // A later check, once a backup is due again, can't write it.
      await Effect.runPromise(monitor.check(start + 3 * 60 * 60 * 1000)).finally(() =>
        chmod(backups, 0o700),
      );

      const failing = (await getJson("/_/status")).backups as Array<Json>;
      assert.strictEqual(failing.length, 1);
      assert.strictEqual(failing[0]!.project, "things");
      assert.include(failing[0]!.error, "periodic backup of things");
      assert.isFalse(failing[0]!.stale);
      const note = await mcp("new", { title: "written while backups fail" });
      assert.isNumber(note.id);

      await Effect.runPromise(monitor.check(start + 5 * 60 * 60 * 1000));
      const recovered = (await getJson("/_/status")).backups as Array<Json>;
      assert.isUndefined(recovered[0]!.error);
      assert.isFalse(recovered[0]!.stale);
    } finally {
      handler = previous;
      await web.dispose();
    }
  });
});

describe("the dashboard API", () => {
  it("serves the forest, a thing's detail and search for the project in the path", async () => {
    const plan = await mcp("new", { title: "a plan", type: "plan" });
    const note = await mcp("new", { title: "a note under it" });
    await mcp("link", { source: note.id, target: plan.id, type: "child_of" });
    await mcp("comment", { id: note.id, body: "a comment" });

    const forest = (await getJson("/md/things/api/forest")) as unknown as Array<Json>;
    assert.deepStrictEqual(
      forest.map((node) => [node.thing.id, node.children?.map((c: Json) => c.thing.id)]),
      [[plan.id, [note.id]]],
    );
    assert.strictEqual(forest[0]!.thing.frontier, "blocked");

    const detail = await getJson(`/md/things/api/things/${note.id}`);
    assert.strictEqual(detail.title, "a note under it");
    assert.deepStrictEqual(
      detail.comments.map((c: Json) => c.body),
      ["a comment"],
    );
    assert.strictEqual(detail.inherited_context[0].id, plan.id);
    assert.strictEqual(detail.created_by, "claude-code/test");

    const found = await getJson("/md/things/api/search?q=note");
    assert.deepStrictEqual(
      found.items.map((t: Json) => t.id),
      [note.id],
    );
    assert.isFalse(found.has_more);

    const missing = await getJson("/md/things/api/things/99", 404);
    assert.strictEqual(missing.code, "not_found");
  });

  it("answers meta with the project, the vocabularies and the store", async () => {
    const meta = await getJson("/md/things/api/meta");
    assert.deepStrictEqual(meta, {
      owner: "md",
      project: "things",
      statuses: ["open", "done", "canceled"],
      frontiers: ["ready", "blocked", "reviewable", "open", "done", "canceled"],
      terminal: ["done", "canceled"],
      store: { path: dir, live: false },
    });
  });

  it("moves the version on every write, the dashboard's own and MCP's", async () => {
    const version = async () => (await getJson("/md/things/api/version")).data_version as number;
    const start = await version();
    assert.strictEqual(await version(), start);
    const note = await mcp("new", { title: "note" });
    const afterMcp = await version();
    assert.notStrictEqual(afterMcp, start);
    const response = await postStatus(note.id, { from: "open", status: "done", message: "done" });
    assert.strictEqual(response.status, 200);
    assert.notStrictEqual(await version(), afterMcp);
  });

  it("writes a status with compare-and-swap, as the owner, and MCP reads it back", async () => {
    const note = await mcp("new", { title: "note" });
    const written = await postStatus(note.id, {
      from: "open",
      status: "canceled",
      message: "not needed",
    });
    const body = (await written.json()) as Json;
    assert.strictEqual(written.status, 200, JSON.stringify(body));
    assert.strictEqual(body.status, "canceled");
    assert.strictEqual(body.updated_by, "md");

    const shown = await mcp("show", { ids: [note.id], fields: "status,comments" });
    assert.strictEqual(shown.items[0].status, "canceled");
    assert.strictEqual(shown.items[0].comments[0].body, "not needed");

    const stale = await postStatus(note.id, { from: "open", status: "done", message: "done" });
    assert.strictEqual(stale.status, 409);
    assert.deepStrictEqual(await stale.json(), {
      error: "status conflict: expected open, but it is canceled",
      code: "conflict",
      detail: { expected: "open", current: "canceled" },
    });
  });

  it("refuses a status write it can't read, or that update refuses", async () => {
    const note = await mcp("new", { title: "note" });
    const noMessage = await postStatus(note.id, { from: "open", status: "done" });
    assert.strictEqual(noMessage.status, 400);
    assert.strictEqual(((await noMessage.json()) as Json).code, "validation");

    const extra = await postStatus(note.id, { from: "open", status: "done", scope: "x" });
    assert.strictEqual(extra.status, 400);
    assert.strictEqual(((await extra.json()) as Json).code, "validation");

    const badJson = await get(`/md/things/api/things/${note.id}/status`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{",
    });
    assert.strictEqual(badJson.status, 400);
    assert.strictEqual(((await badJson.json()) as Json).code, "invalid_json");

    const tooBig = await postStatus(note.id, {
      from: "open",
      status: "done",
      message: "x".repeat(100_000),
    });
    assert.strictEqual(tooBig.status, 413);
    assert.strictEqual(((await tooBig.json()) as Json).code, "too_large");

    const crossOrigin = await get(`/md/things/api/things/${note.id}/status`, {
      method: "POST",
      headers: { "content-type": "application/json", "sec-fetch-site": "cross-site" },
      body: JSON.stringify({ from: "open", status: "done", message: "x" }),
    });
    assert.strictEqual(crossOrigin.status, 403);

    const shown = await mcp("show", { ids: [note.id], fields: "status" });
    assert.strictEqual(shown.items[0].status, "open");
  });

  it("answers 404 for a project that doesn't exist and for an unknown API route", async () => {
    const project = await getJson("/md/nope/api/forest", 404);
    assert.strictEqual(project.code, "not_found");
    assert.include(project.error, "md/things");
    assert.strictEqual((await getJson("/someone/things/api/forest", 404)).code, "not_found");
    assert.strictEqual((await getJson("/md/things/api/nope", 404)).code, "not_found");
  });
});

describe("the dashboard pages", () => {
  it("lists the projects at /_/projects", async () => {
    await writeFile(join(dir, "projects", "other.db"), "");
    assert.deepStrictEqual(await getJson("/_/projects"), {
      projects: [
        { owner: "md", project: "other" },
        { owner: "md", project: "things" },
      ],
    });
  });

  it("lists a project its first MCP request created; the dashboard creates none", async () => {
    for (const path of ["/md/typo", "/md/typo/", "/md/typo/api/forest", "/md/typo/api/meta"]) {
      assert.strictEqual((await get(path)).status, 404, path);
    }
    assert.deepStrictEqual(await getJson("/_/projects"), {
      projects: [{ owner: "md", project: "things" }],
    });

    await mcp("new", { title: "first" }, "fresh");
    assert.deepStrictEqual(await getJson("/_/projects"), {
      projects: [
        { owner: "md", project: "fresh" },
        { owner: "md", project: "things" },
      ],
    });
    const forest = await getJson("/md/fresh/api/forest");
    assert.include(JSON.stringify(forest), "first");
  });

  it("serves the SPA at /, a project's path and a thing's path, and its assets", async () => {
    for (const path of ["/", "/md/things", "/md/things/", "/md/things/42"]) {
      const response = await get(path);
      assert.strictEqual(response.status, 200, path);
      assert.strictEqual(response.headers.get("content-type"), "text/html", path);
      assert.include(await response.text(), "<title>things</title>", path);
    }
    const asset = await get("/_/assets/index-abc.js");
    assert.strictEqual(asset.status, 200);
    assert.strictEqual(asset.headers.get("content-type"), "text/javascript");
    assert.strictEqual((await get("/_/assets/missing.js")).status, 404);
    assert.strictEqual((await get("/_/assets/..%2F..%2Fconfig.json")).status, 404);
    assert.strictEqual((await get("/md/nope/")).status, 404);
  });

  it("redirects an imported thing's old id, or a unique prefix of it, to its integer id", async () => {
    const note = await mcp("new", { title: "note" });
    const other = await mcp("new", { title: "other" });
    await mcp("update", { id: note.id, properties: { thing_oid: "pj3633mwv8gj2kq1" } });
    await mcp("update", { id: other.id, properties: { thing_oid: "pj36zzzzzzzzzzzz" } });
    for (const path of ["pj3633mwv8gj2kq1", "pj3633mw", "PJ3633MW"]) {
      const response = await get(`/md/things/${path}?tag=x`);
      assert.strictEqual(response.status, 301, path);
      assert.strictEqual(response.headers.get("location"), `/md/things/${note.id}?tag=x`, path);
    }
    // No match, or a prefix two things share, serves the SPA, which falls back
    // to the project's list.
    for (const path of ["d5yv1mna58ew178n", "pj36"]) {
      assert.strictEqual((await get(`/md/things/${path}`)).status, 200, path);
    }
    assert.strictEqual((await getJson("/md/things/api/things/pj36", 400)).code, "ambiguous_prefix");
    assert.strictEqual((await getJson("/md/things/api/things/pj3633mw")).id, note.id);
  });
});
