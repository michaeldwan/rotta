import { Directory } from "@things/core";
import { layerApp, layerDashboardAssets } from "@things/server";
import { Effect, Layer } from "effect";
import type { SqlClient } from "effect/sql/SqlClient";
import { HttpRouter } from "effect/http";
import { chmod, mkdir, mkdtemp, readdir, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, assert, beforeEach, describe, it } from "vitest";
import { makeBackupMonitor } from "../src/backupStatus.ts";
import { layerPrimeText } from "../src/primeText.ts";
import { layerDirectoryDatabase } from "../src/ProjectDatabase.ts";
import { layerOwnerIdentity, layerStoreDirectory } from "../src/StoreDirectory.ts";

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
  const dist = new Map([
    ["index.html", new TextEncoder().encode("<!doctype html><title>things</title>")],
    ["_/assets/index-abc.js", new TextEncoder().encode("console.log(1)")],
  ]);
  const app = layerApp({ version: "test", store: { path: dir, live: false } }).pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        layerStoreDirectory(dir),
        layerOwnerIdentity(dir),
        layerPrimeText,
        layerDashboardAssets(dist),
      ),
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

/** /_/projects with each project's name and aliases only, for the tests about which are listed. */
const listedProjects = async () => {
  const { projects } = (await getJson("/_/projects")) as { projects: Array<Json> };
  return { projects: projects.map(({ project, aliases }) => ({ project, aliases })) };
};

const postStatus = (
  id: number | string,
  body: unknown,
  project = "things",
  headers: Record<string, string> = {},
) =>
  get(`/${project}/-/api/things/${id}/status`, {
    method: "POST",
    headers: { ...headers, "content-type": "application/json" },
    body: JSON.stringify(body),
  });

let rpc = 0;
const mcp = async (name: string, args: Json, project = "things") => {
  const response = await get("/mcp", {
    method: "POST",
    headers: {
      "x-things-project": project,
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

  /**
   * Runs `test` with the app serving `/_/status` from a backup monitor of the
   * store, whose checks it runs itself.
   */
  const withMonitor = async (
    test: (monitor: ReturnType<typeof makeBackupMonitor>) => Promise<void>,
  ) => {
    const monitor = makeBackupMonitor(dir);
    const app = layerApp({ version: "test" }).pipe(
      Layer.provideMerge(
        Layer.mergeAll(
          layerStoreDirectory(dir),
          layerOwnerIdentity(dir),
          layerPrimeText,
          monitor.layer,
        ),
      ),
    );
    const web = HttpRouter.toWebHandler(app, { disableLogger: true });
    const previous = handler;
    handler = (request) => web.handler(request);
    try {
      await test(monitor);
    } finally {
      handler = previous;
      await web.dispose();
    }
  };

  /** Runs a check, `at`, while `backups` can't be written. */
  const checkUnwritable = (
    monitor: ReturnType<typeof makeBackupMonitor>,
    backups: string,
    at: number,
  ) =>
    chmod(backups, 0o500).then(() =>
      Effect.runPromise(monitor.check(at)).finally(() => chmod(backups, 0o700)),
    );

  const hours = 60 * 60 * 1000;

  it("reports a failing backup, keeps MCP working, and clears it once a backup succeeds", () =>
    withMonitor(async (monitor) => {
      const start = Date.now();
      await Effect.runPromise(monitor.check(start));
      // A later check, once a backup is due again, can't write it.
      await checkUnwritable(monitor, join(dir, "backups", "things"), start + 3 * hours);

      const failing = (await getJson("/_/status")).backups as Array<Json>;
      assert.strictEqual(failing[0]!.project, "things");
      assert.include(failing[0]!.error, "periodic backup of things");
      assert.isFalse(failing[0]!.stale);
      const note = await mcp("create", { title: "written while backups fail" });
      assert.isNumber(note.id);

      await Effect.runPromise(monitor.check(start + 5 * hours));
      const recovered = (await getJson("/_/status")).backups as Array<Json>;
      assert.isUndefined(recovered[0]!.error);
      assert.isFalse(recovered[0]!.stale);
    }));

  it("reports a failing backup of directory.db after the projects', and clears it once one succeeds", () =>
    withMonitor(async (monitor) => {
      // The first request opens the store's directory, creating directory.db.
      await getJson("/_/projects");
      const start = Date.now();
      await Effect.runPromise(monitor.check(start));
      await checkUnwritable(monitor, join(dir, "backups", "@directory"), start + 3 * hours);

      const failing = (await getJson("/_/status")).backups as Array<Json>;
      assert.strictEqual(failing.length, 2);
      assert.strictEqual(failing[0]!.project, "things");
      assert.isUndefined(failing[0]!.error);
      assert.isTrue(failing[1]!.directory);
      assert.notProperty(failing[1]!, "project");
      assert.include(failing[1]!.error, "periodic backup of directory.db");
      assert.isFalse(failing[1]!.stale);
      assert.isString(failing[1]!.checked_at);
      assert.isString(failing[1]!.newest_backup_at);

      await Effect.runPromise(monitor.check(start + 5 * hours));
      const recovered = (await getJson("/_/status")).backups as Array<Json>;
      assert.isTrue(recovered[1]!.directory);
      assert.isUndefined(recovered[1]!.error);
      assert.isFalse(recovered[1]!.stale);
    }));

  it("reports directory.db stale once a check finds it has no backup", () =>
    withMonitor(async (monitor) => {
      await getJson("/_/projects");
      const unchecked = (await getJson("/_/status")).backups as Array<Json>;
      assert.deepStrictEqual(unchecked[1], { directory: true, stale: false });

      // Listing the projects opened things.db, whose first migration backed
      // it up into backups/things.
      await mkdir(join(dir, "backups"), { recursive: true });
      await checkUnwritable(monitor, join(dir, "backups"), Date.now());
      const failing = (await getJson("/_/status")).backups as Array<Json>;
      assert.isTrue(failing[1]!.directory);
      assert.isTrue(failing[1]!.stale);
      assert.include(failing[1]!.error, "periodic backup of directory.db");
    }));
});

describe("the dashboard API", () => {
  it("serves the forest, the list, a thing's detail and search for the project in the path", async () => {
    const plan = await mcp("create", { title: "a plan", type: "plan" });
    const note = await mcp("create", { title: "a note under it" });
    await mcp("link", { source: note.id, target: plan.id, type: "child_of" });
    await mcp("add_comment", { id: note.id, body: "a comment" });

    const forest = (await getJson("/things/-/api/forest")) as unknown as Array<Json>;
    assert.deepStrictEqual(
      forest.map((node) => [node.thing.id, node.children?.map((c: Json) => c.thing.id)]),
      [[plan.id, [note.id]]],
    );
    assert.strictEqual(forest[0]!.thing.frontier, "blocked");

    const list = (await getJson("/things/-/api/things")).things as Array<Json>;
    assert.deepStrictEqual(
      list.map((thing) => [thing.id, thing.parent_ids, thing.frontier]),
      [
        [plan.id, undefined, "blocked"],
        [note.id, [plan.id], "open"],
      ],
    );
    assert.deepStrictEqual(list[0]!.frontier_reasons, [{ type: "no_goals", thing_id: plan.id }]);

    const detail = await getJson(`/things/-/api/things/${note.id}`);
    assert.strictEqual(detail.title, "a note under it");
    assert.deepStrictEqual(
      detail.comments.map((c: Json) => c.body),
      ["a comment"],
    );
    assert.deepStrictEqual(detail.ancestor_ids, [plan.id]);
    assert.strictEqual(detail.ancestors[0].id, plan.id);
    assert.deepStrictEqual(detail.created_by, { user: "md", agent: "claude-code" });

    const found = await getJson("/things/-/api/search?q=note");
    assert.deepStrictEqual(
      found.items.map((t: Json) => t.id),
      [note.id],
    );
    assert.isFalse(found.has_more);

    const missing = await getJson("/things/-/api/things/99", 404);
    assert.strictEqual(missing.code, "not_found");
  });

  it("answers meta with the project, the vocabularies, the store and polling for changes", async () => {
    const meta = await getJson("/things/-/api/meta");
    assert.deepStrictEqual(meta, {
      project: "things",
      statuses: ["open", "done", "canceled"],
      frontiers: ["ready", "blocked", "reviewable", "open", "done", "canceled"],
      terminal: ["done", "canceled"],
      store: { path: dir, live: false },
      changes: "poll",
    });
  });

  it("moves the version on every write, the dashboard's own and MCP's", async () => {
    const version = async () => (await getJson("/things/-/api/version")).data_version as number;
    const start = await version();
    assert.strictEqual(await version(), start);
    const note = await mcp("create", { title: "note" });
    const afterMcp = await version();
    assert.notStrictEqual(afterMcp, start);
    const response = await postStatus(note.id, { from: "open", status: "done", message: "done" });
    assert.strictEqual(response.status, 200);
    assert.notStrictEqual(await version(), afterMcp);
  });

  it("writes a status with compare-and-swap, as web and the owner, and MCP reads it back", async () => {
    const note = await mcp("create", { title: "note" });
    // A dashboard write's actor is agent web and its user, whatever X-Things-* headers it carries.
    const written = await postStatus(
      note.id,
      { from: "open", status: "canceled", message: "not needed" },
      "things",
      { "x-things-host": "laptop", "x-things-session": "s", "x-things-model": "m" },
    );
    const body = (await written.json()) as Json;
    assert.strictEqual(written.status, 200, JSON.stringify(body));
    assert.strictEqual(body.status, "canceled");
    assert.deepStrictEqual(body.updated_by, { user: "md", agent: "web" });

    const shown = await mcp("show", { ids: [note.id], fields: ["status", "comments"] });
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
    const note = await mcp("create", { title: "note" });
    const noMessage = await postStatus(note.id, { from: "open", status: "done" });
    assert.strictEqual(noMessage.status, 400);
    assert.strictEqual(((await noMessage.json()) as Json).code, "validation");

    const extra = await postStatus(note.id, { from: "open", status: "done", scope: "x" });
    assert.strictEqual(extra.status, 400);
    assert.strictEqual(((await extra.json()) as Json).code, "validation");

    const badJson = await get(`/things/-/api/things/${note.id}/status`, {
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

    const crossOrigin = await get(`/things/-/api/things/${note.id}/status`, {
      method: "POST",
      headers: { "content-type": "application/json", "sec-fetch-site": "cross-site" },
      body: JSON.stringify({ from: "open", status: "done", message: "x" }),
    });
    assert.strictEqual(crossOrigin.status, 403);

    const shown = await mcp("show", { ids: [note.id], fields: ["status"] });
    assert.strictEqual(shown.items[0].status, "open");
  });

  it("answers 404 for a project that doesn't exist and for an unknown route", async () => {
    const project = await getJson("/nope/-/api/forest", 404);
    assert.strictEqual(project.code, "not_found");
    assert.include(project.error, "existing: things");
    for (const path of [
      // The owner is no longer part of a project's path.
      "/md/things/-/api/forest",
      "/things/-/api/nope",
      "/things/-/api/forest/x",
      "/things/-/api/things/1/status",
      "/things/-/api",
      "/things/-/1/x",
      "/-/api/forest",
      "/_/nope",
      // `-` and `_` are never a segment of a name, encoded or not.
      "/things/%2D/api/forest",
    ]) {
      assert.strictEqual((await getJson(path, 404)).code, "not_found", path);
    }
    // A path that isn't valid percent-encoding matches no route.
    assert.strictEqual((await get("/things/%ZZ/")).status, 404);
    const wrongMethod = await get("/things/-/api/forest", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    assert.strictEqual(wrongMethod.status, 404);
  });

  it("serves a project whose name has a slash, and records web and the owner as a write's actor", async () => {
    const note = await mcp("create", { title: "a demo note" }, "scratch/demo");
    const forest = await getJson("/scratch/demo/-/api/forest");
    assert.include(JSON.stringify(forest), "a demo note");
    assert.strictEqual((await getJson("/scratch/demo/-/api/meta")).project, "scratch/demo");
    assert.strictEqual(
      (await getJson(`/scratch/demo/-/api/things/${note.id}`)).title,
      "a demo note",
    );
    const written = await postStatus(
      note.id,
      { from: "open", status: "done", message: "done" },
      "scratch/demo",
    );
    const body = (await written.json()) as Json;
    assert.strictEqual(written.status, 200, JSON.stringify(body));
    assert.deepStrictEqual(body.updated_by, { user: "md", agent: "web" });
    // Its things aren't another project's, and a prefix of its name is no project.
    assert.notInclude(JSON.stringify(await getJson("/things/-/api/forest")), "a demo note");
    assert.strictEqual((await get("/scratch/")).status, 404);
  });
});

describe("the dashboard pages", () => {
  it("lists the projects at /_/projects, by name", async () => {
    await writeFile(join(dir, "projects", "other.db"), "");
    await writeFile(join(dir, "projects", "scratch+demo.db"), "");
    assert.deepStrictEqual(await listedProjects(), {
      projects: [
        { project: "other", aliases: [] },
        { project: "scratch/demo", aliases: [] },
        { project: "things", aliases: [] },
      ],
    });
  });

  it("lists each project's counts and last change, and none for a database it can't read", async () => {
    await writeFile(join(dir, "projects", "broken.db"), "not a database");
    const plan = await mcp("create", { title: "a plan with no goals", type: "plan" });
    await mcp("create", { title: "an inbox note" });
    const listed = (await getJson("/_/projects")).projects as Array<Json>;
    assert.deepStrictEqual(listed[0], { project: "broken", aliases: [] });
    const shown = (await mcp("show", { ids: [plan.id], fields: ["updated_at"] })).items[0];
    assert.isAtLeast(Date.parse(listed[1]!.updated_at), Date.parse(shown.updated_at));
    assert.deepStrictEqual(listed[1], {
      project: "things",
      aliases: [],
      counts: { needs_you: 1, claimed: 0, ready: 0, inbox: 1 },
      updated_at: listed[1]!.updated_at,
    });
  });

  it("lists a project its first MCP request created; the dashboard creates none", async () => {
    for (const path of ["/typo", "/typo/", "/typo/-/1", "/typo/-/api/forest", "/typo/-/api/meta"]) {
      assert.strictEqual((await get(path)).status, 404, path);
    }
    assert.deepStrictEqual(await listedProjects(), {
      projects: [{ project: "things", aliases: [] }],
    });

    await mcp("create", { title: "first" }, "fresh");
    assert.deepStrictEqual(await listedProjects(), {
      projects: [
        { project: "fresh", aliases: [] },
        { project: "things", aliases: [] },
      ],
    });
    const forest = await getJson("/fresh/-/api/forest");
    assert.include(JSON.stringify(forest), "first");
  });

  it("serves the SPA at /, a project's path and a thing's path, and its assets", async () => {
    await writeFile(join(dir, "projects", "scratch+demo.db"), "");
    for (const path of [
      "/",
      "/things",
      "/things/",
      "/things/-/42",
      "/scratch/demo/",
      "/scratch/demo/-/42",
    ]) {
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
    assert.strictEqual((await get("/nope/")).status, 404);
  });

  it("serves a project named mcp at /mcp/, and MCP at /mcp", async () => {
    await mcp("create", { title: "in mcp" }, "mcp");
    for (const path of ["/mcp/", "/mcp/-/1"]) {
      const response = await get(path);
      assert.strictEqual(response.status, 200, path);
      assert.include(await response.text(), "<title>things</title>", path);
    }
    assert.include(JSON.stringify(await getJson("/mcp/-/api/forest")), "in mcp");
    // MCP still answers at /mcp, for the project the header names.
    assert.strictEqual((await mcp("list", {}, "mcp")).items.length, 1);
  });

  it("redirects an imported thing's old id, or a unique prefix of it, to its integer id", async () => {
    const note = await mcp("create", { title: "note" });
    const other = await mcp("create", { title: "other" });
    await mcp("update", { id: note.id, properties: { thing_oid: "pj3633mwv8gj2kq1" } });
    await mcp("update", { id: other.id, properties: { thing_oid: "pj36zzzzzzzzzzzz" } });
    for (const path of ["pj3633mwv8gj2kq1", "pj3633mw", "PJ3633MW"]) {
      const response = await get(`/things/-/${path}?tag=x`);
      assert.strictEqual(response.status, 301, path);
      assert.strictEqual(response.headers.get("location"), `/things/-/${note.id}?tag=x`, path);
    }
    // No match, or a prefix two things share, serves the SPA, which falls back
    // to the project's list.
    for (const path of ["d5yv1mna58ew178n", "pj36"]) {
      assert.strictEqual((await get(`/things/-/${path}`)).status, 200, path);
    }
    assert.strictEqual((await getJson("/things/-/api/things/pj36", 400)).code, "ambiguous_prefix");
    assert.strictEqual((await getJson("/things/-/api/things/pj3633mw")).id, note.id);
  });
});

describe("a project's aliases", () => {
  // Writes the store's directory as another process would: through a
  // connection of its own, after the server opened it on its first request.
  const onDirectory = async (operation: Effect.Effect<unknown, unknown, SqlClient>) => {
    await get("/_/projects");
    await Effect.runPromise(
      operation.pipe(
        Effect.provide(
          layerDirectoryDatabase(join(dir, "directory.db"), join(dir, "backups", "@directory")),
        ),
      ),
    );
  };
  const addAlias = (project: string, alias: string) =>
    onDirectory(Directory.addAlias(project, alias));

  it("lists each project with its aliases at /_/projects", async () => {
    await writeFile(join(dir, "projects", "other.db"), "");
    await addAlias("things", "t");
    await addAlias("things", "scratch/stuff");
    assert.deepStrictEqual(await listedProjects(), {
      projects: [
        { project: "other", aliases: [] },
        { project: "things", aliases: ["scratch/stuff", "t"] },
      ],
    });
  });

  it("redirects an alias's paths to the project's own, keeping the rest and the query", async () => {
    await addAlias("things", "scratch/stuff");
    for (const [path, location] of [
      ["/scratch/stuff", "/things/"],
      ["/scratch/stuff/", "/things/"],
      ["/scratch/stuff/-/42?tag=x", "/things/-/42?tag=x"],
      ["/scratch/stuff/-/api/forest", "/things/-/api/forest"],
      ["/scratch/stuff/-/api/search?q=a%20b", "/things/-/api/search?q=a%20b"],
    ] as const) {
      const response = await get(path);
      assert.strictEqual(response.status, 307, path);
      assert.strictEqual(response.headers.get("location"), location, path);
    }
    // A status write is redirected too, keeping its method and body.
    const write = await postStatus(1, { from: "open", to: "done" }, "scratch/stuff");
    assert.strictEqual(write.status, 307);
    assert.strictEqual(write.headers.get("location"), "/things/-/api/things/1/status");
  });

  it("redirects a project's name or alias in another case to the project's own", async () => {
    await addAlias("things", "t");
    for (const [path, location] of [
      ["/THINGS/", "/things/"],
      ["/Things/-/42?tag=x", "/things/-/42?tag=x"],
      ["/T/", "/things/"],
      ["/T/-/api/forest", "/things/-/api/forest"],
    ] as const) {
      const response = await get(path);
      assert.strictEqual(response.status, 307, path);
      assert.strictEqual(response.headers.get("location"), location, path);
    }
  });

  it("renames a project whose database is renamed in another case while the server runs", async () => {
    await addAlias("things", "t");
    // Renamed by hand before the server opened it, through a temporary name,
    // which a case-insensitive filesystem needs.
    await rename(join(dir, "projects", "things.db"), join(dir, "projects", "tmp.db"));
    await rename(join(dir, "projects", "tmp.db"), join(dir, "projects", "Things.db"));

    assert.deepStrictEqual(await listedProjects(), {
      projects: [{ project: "Things", aliases: ["t"] }],
    });
    for (const [path, location] of [
      ["/things/", "/Things/"],
      ["/t/-/api/meta", "/Things/-/api/meta"],
    ] as const) {
      const response = await get(path);
      assert.strictEqual(response.status, 307, path);
      assert.strictEqual(response.headers.get("location"), location, path);
    }
    assert.strictEqual((await getJson("/Things/-/api/meta")).project, "Things");

    // MCP reaches it through its alias and its old name, creating nothing.
    for (const name of ["t", "things"]) {
      const created = await mcp("create", { title: `through ${name}` }, name);
      assert.notProperty(created, "created_project");
    }
    const forest = JSON.stringify(await getJson("/Things/-/api/forest"));
    assert.include(forest, "through t");
    assert.include(forest, "through things");
    const databases = (await readdir(join(dir, "projects"))).filter((name) => name.endsWith(".db"));
    assert.deepStrictEqual(databases, ["Things.db"]);
  });

  it("lists and serves a database added while the server runs, unless the directory refuses its name", async () => {
    await addAlias("things", "t");
    // Another process creates two databases: one whose name is free, and one
    // named like the alias in another case, which names the alias's project.
    await writeFile(join(dir, "projects", "late.db"), "");
    await writeFile(join(dir, "projects", "T.db"), "");
    assert.deepStrictEqual(await listedProjects(), {
      projects: [
        { project: "late", aliases: [] },
        { project: "things", aliases: ["t"] },
      ],
    });
    assert.strictEqual((await getJson("/late/-/api/meta")).project, "late");
    assert.strictEqual((await get("/late/")).status, 200);
    const alias = await get("/T/-/api/forest");
    assert.strictEqual(alias.status, 307);
    assert.strictEqual(alias.headers.get("location"), "/things/-/api/forest");

    // Deleted by hand, it stays registered but leaves the list.
    await rm(join(dir, "projects", "late.db"));
    assert.deepStrictEqual(await listedProjects(), {
      projects: [{ project: "things", aliases: ["t"] }],
    });
  });

  it("serves an alias's MCP requests as the project, by its own name", async () => {
    await addAlias("things", "t");
    const created = await mcp("create", { title: "through the alias" }, "t");
    assert.notProperty(created, "created_project");
    const forest = await getJson("/things/-/api/forest");
    assert.include(JSON.stringify(forest), "through the alias");
    assert.strictEqual((await getJson("/things/-/api/meta")).project, "things");
  });
});
