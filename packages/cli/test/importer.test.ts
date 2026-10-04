// The importer's core behavior, run in process: which things an import takes,
// ids continuing the project's counter, skipping what a project already
// holds, rolling back on failure, and dropping edges.
import { digestFields } from "@things/core";
import { layerApp } from "@things/server";
import { Effect, Layer } from "effect";
import { HttpRouter } from "effect/http";
import { existsSync } from "node:fs";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, assert, describe, it } from "vitest";
import { layerDashboardAssets } from "../src/dashboardAssets.ts";
import { importProject, readSnapshot, selectThings } from "../src/importer.ts";
import { layerPrimeText } from "../src/primeText.ts";
import { layerOwnerIdentity, layerStoreDirectory } from "../src/StoreDirectory.ts";
import { A, B, edge, goId, writeSnapshot } from "./goSnapshot.ts";

type Json = Record<string, any>; // oxlint-disable-line typescript/no-explicit-any

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const tempDir = async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "things-importer-")));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
};

const importInto = (dir: string, project: string, scopes: Array<string>, snapshot: string) =>
  Effect.runPromise(importProject({ dir, project, scopes, snapshot }));

const importFails = (dir: string, project: string, scopes: Array<string>, snapshot: string) =>
  Effect.runPromise(Effect.flip(importProject({ dir, project, scopes, snapshot })));

const query = (dir: string, project: string, sql: string) => {
  const db = new DatabaseSync(join(dir, "projects", `${project}.db`), { readOnly: true });
  try {
    return db.prepare(sql).all() as Array<Record<string, unknown>>;
  } finally {
    db.close();
  }
};

const oldIds = (dir: string, project: string) =>
  query(
    dir,
    project,
    `SELECT thing_id AS id, json_extract(value, '$') AS old_id FROM properties
     WHERE key = 'thing_oid' ORDER BY thing_id`,
  );

const counter = (dir: string, project: string) =>
  query(dir, project, `SELECT value FROM counters WHERE name = 'things'`)[0]?.["value"];

describe("selectThings", () => {
  it("takes the live things carrying a scope, and the unscoped things under them", async () => {
    const dir = await tempDir();
    const ids = {
      plan: goId("p"),
      task: goId("t"),
      child: goId("c"),
      grandchild: goId("g"),
      both: goId("m"),
      beta: goId("b"),
      underBeta: goId("u"),
      orphan: goId("o"),
      deleted: goId("d"),
      deletedChild: goId("x"),
      looseChild: goId("l"),
      otherScope: goId("s"),
    };
    const path = writeSnapshot(
      dir,
      [
        { id: ids.plan, scopes: [A], created_at: 1 },
        { id: ids.task, scopes: [A], created_at: 2 },
        { id: ids.child, created_at: 3 },
        { id: ids.grandchild, created_at: 4 },
        // Scopes in two projects: taken by either.
        { id: ids.both, scopes: [A, B], created_at: 5 },
        // Scoped elsewhere: not taken, nor the unscoped thing under it.
        { id: ids.beta, scopes: [B], created_at: 6 },
        { id: ids.underBeta, created_at: 7 },
        // No scope and no selected ancestor.
        { id: ids.orphan, created_at: 8 },
        // Deleted, so not taken, nor anything only under it.
        { id: ids.deleted, scopes: [A], created_at: 9, deleted: true },
        { id: ids.deletedChild, created_at: 10, deleted: true },
        // Under a selected thing only through a soft-deleted edge.
        { id: ids.looseChild, created_at: 11 },
        { id: ids.otherScope, scopes: ["project:alpha"], created_at: 12 },
      ],
      (db) => {
        edge(db, ids.task, ids.plan, "child_of");
        edge(db, ids.child, ids.task, "child_of");
        edge(db, ids.grandchild, ids.child, "child_of");
        edge(db, ids.beta, ids.plan, "child_of");
        edge(db, ids.underBeta, ids.beta, "child_of");
        edge(db, ids.deletedChild, ids.plan, "child_of");
        edge(db, ids.looseChild, ids.plan, "child_of", true);
        edge(db, ids.orphan, ids.plan, "blocks");
      },
    );
    const snapshot = await Effect.runPromise(readSnapshot(path));

    assert.deepStrictEqual(
      [...selectThings(snapshot, [A])].toSorted(),
      [ids.plan, ids.task, ids.child, ids.grandchild, ids.both].toSorted(),
    );
    assert.deepStrictEqual(
      [...selectThings(snapshot, [A, "project:alpha"])].toSorted(),
      [ids.plan, ids.task, ids.child, ids.grandchild, ids.both, ids.otherScope].toSorted(),
    );
    assert.deepStrictEqual(
      [...selectThings(snapshot, [B])].toSorted(),
      [ids.both, ids.beta, ids.underBeta].toSorted(),
    );
    assert.deepStrictEqual([...selectThings(snapshot, ["git:example.com/none"])], []);
  });
});

describe("importProject", () => {
  it("continues the project's counter while the server has the project open", async () => {
    const dir = await tempDir();
    await writeFile(join(dir, "config.json"), JSON.stringify({ owner: "md" }));
    const dist = new Map([
      ["index.html", new TextEncoder().encode("<!doctype html><title>things</title>")],
    ]);
    const web = HttpRouter.toWebHandler(
      layerApp({ version: "test", store: { path: dir, live: false } }).pipe(
        Layer.provideMerge(
          Layer.mergeAll(
            layerStoreDirectory(dir),
            layerOwnerIdentity(dir),
            layerPrimeText,
            layerDashboardAssets(dist),
          ),
        ),
      ),
      { disableLogger: true },
    );
    cleanups.push(() => web.dispose());
    let rpc = 0;
    const mcp = async (name: string, args: Json) => {
      const response = await web.handler(
        new Request("http://127.0.0.1/mcp", {
          method: "POST",
          headers: {
            "x-things-project": "alpha",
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
        }),
      );
      const envelope = (await response.json()) as Json;
      assert.notStrictEqual(envelope.result?.isError, true, JSON.stringify(envelope));
      return envelope.result.structuredContent as Json;
    };

    // The first MCP request creates the project, and the server holds it open.
    assert.strictEqual((await mcp("create", { title: "made in TS" })).id, 1);

    const plan = goId("p");
    const task = goId("t");
    const path = writeSnapshot(dir, [
      { id: task, scopes: [A], created_at: 2000 },
      { id: plan, type: "plan", scopes: [A], created_at: 1000 },
    ]);
    const result = await importInto(dir, "alpha", [A], path);
    assert.deepInclude(result.project, { created: false, things: 2, skipped: 0 });

    // Oldest first, after the thing already there.
    assert.deepStrictEqual(oldIds(dir, "alpha"), [
      { id: 2, old_id: plan },
      { id: 3, old_id: task },
    ]);
    assert.strictEqual(counter(dir, "alpha"), 3);
    // The server finds them by their old ids through the properties filter.
    const listed = await mcp("list", {
      filter: { properties: { thing_oid: [plan, task] } },
      fields: ["id", "title"],
    });
    assert.deepStrictEqual(
      (listed.items as Array<Json>).map((thing) => thing.id),
      [2, 3],
    );
    assert.strictEqual((await mcp("create", { title: "after the import" })).id, 4);
  });

  it("computes the content digests of the things it imports", async () => {
    const dir = await tempDir();
    const plan = goId("p");
    const task = goId("t");
    const path = writeSnapshot(
      dir,
      [
        { id: plan, type: "plan", title: "Plan", body: "why", scopes: [A], created_at: 1000 },
        { id: task, title: "Task", body: "", scopes: [A], created_at: 2000 },
      ],
      (db) => edge(db, task, plan, "child_of"),
    );
    await importInto(dir, "alpha", [A], path);

    const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");
    const [row] = query(
      dir,
      "alpha",
      `SELECT hex(content_digest) AS content FROM things WHERE id = 1`,
    );
    assert.deepStrictEqual(row, {
      content: hex(Effect.runSync(digestFields(["Plan", "why"]))).toUpperCase(),
    });
    // The task has no body, so only the plan is queued.
    assert.deepStrictEqual(query(dir, "alpha", `SELECT thing_id FROM summary_queue`), [
      { thing_id: 1 },
    ]);
  });

  it("skips things the project already holds, resolving edges and prose to them", async () => {
    const dir = await tempDir();
    const plan = goId("p");
    const task = goId("t");
    const first = writeSnapshot(
      dir,
      [
        { id: plan, type: "plan", title: "Plan", scopes: [A], created_at: 1000 },
        { id: task, title: "Task", scopes: [A], created_at: 2000 },
      ],
      (db) => edge(db, task, plan, "child_of"),
      "things-20260930T000000Z-manual.db",
    );
    const once = await importInto(dir, "alpha", [A], first);
    assert.deepInclude(once.project, { created: true, things: 2, skipped: 0 });

    // Since then: the task was deleted in the project, and in Go a thing was
    // added that names both and links to both.
    const db = new DatabaseSync(join(dir, "projects", "alpha.db"));
    db.exec(`UPDATE things SET deleted_at = 5000 WHERE id = 2`);
    db.close();
    const added = goId("n");
    const second = writeSnapshot(
      dir,
      [
        { id: plan, type: "plan", title: "renamed in Go", scopes: [A], created_at: 1000 },
        { id: task, title: "Task", scopes: [A], created_at: 2000 },
        {
          id: added,
          title: "Added",
          scopes: [A],
          body: `Under ${plan}, after ${task.slice(0, 9)}.`,
          created_at: 3000,
        },
      ],
      (db) => {
        edge(db, task, plan, "child_of");
        edge(db, added, plan, "child_of");
        edge(db, added, task, "blocks");
      },
      "things-20261001T000000Z-manual.db",
    );
    const again = await importInto(dir, "alpha", [A], second);
    assert.deepInclude(again.project, { created: false, things: 1, skipped: 2, edges: 1 });
    assert.deepStrictEqual(again.skipped, [
      { old_id: plan, id: 1, title: "renamed in Go" },
      { old_id: task, id: 2, title: "Task" },
    ]);
    // The task is deleted in the project, so an edge to it has no other end.
    assert.deepStrictEqual(again.dropped, [
      { type: "blocks", source: added, target: task, outside: task, deleted: false },
    ]);
    assert.deepStrictEqual(again.rewrittenIds, { fields: 1, full: 1, prefix: 1 });
    assert.deepStrictEqual(query(dir, "alpha", `SELECT id, title, body FROM things ORDER BY id`), [
      { id: 1, title: "Plan", body: "body with #ref aaaaaaaaaaaaaaaa" },
      { id: 2, title: "Task", body: "body with #ref aaaaaaaaaaaaaaaa" },
      { id: 3, title: "Added", body: "Under #1, after #2." },
    ]);
    assert.deepStrictEqual(
      query(dir, "alpha", `SELECT source_id, target_id, type FROM edges ORDER BY source_id`),
      [
        { source_id: 2, target_id: 1, type: "child_of" },
        { source_id: 3, target_id: 1, type: "child_of" },
      ],
    );

    // A third run adds nothing.
    const third = await importInto(dir, "alpha", [A], second);
    assert.deepInclude(third.project, { things: 0, skipped: 3, edges: 0 });
    assert.deepStrictEqual(third.dropped, []);
    assert.deepStrictEqual(oldIds(dir, "alpha"), [
      { id: 1, old_id: plan },
      { id: 2, old_id: task },
      { id: 3, old_id: added },
    ]);
    assert.strictEqual(counter(dir, "alpha"), 3);
  });

  it("rolls back a failed import, leaving the project as it was", async () => {
    const dir = await tempDir();
    const kept = goId("k");
    await importInto(
      dir,
      "alpha",
      [A],
      writeSnapshot(dir, [{ id: kept, scopes: [A], created_at: 1 }], undefined, "first.db"),
    );
    // The second thing's type isn't one the TS schema allows, so its insert
    // fails after the first thing's.
    const failing = writeSnapshot(
      dir,
      [
        { id: kept, scopes: [A], created_at: 1 },
        { id: goId("q"), scopes: [A], created_at: 2 },
        { id: goId("r"), type: "epic", scopes: [A], created_at: 3 },
      ],
      undefined,
      "failing.db",
    );
    const error = await importFails(dir, "alpha", [A], failing);
    assert.strictEqual(error._tag, "ImportError");
    assert.include(error.message, "CHECK constraint failed");
    assert.deepStrictEqual(oldIds(dir, "alpha"), [{ id: 1, old_id: kept }]);
    assert.strictEqual(counter(dir, "alpha"), 1);

    // A project the failed import would have created isn't left behind.
    await importFails(dir, "beta", [A], failing);
    assert.isFalse(existsSync(join(dir, "projects", "beta.db")));
  });

  it("drops the edges whose other end isn't in the project after the import", async () => {
    const dir = await tempDir();
    const x = goId("x");
    const y = goId("y");
    const elsewhere = goId("z");
    const gone = goId("g");
    const path = writeSnapshot(
      dir,
      [
        { id: x, scopes: [A], created_at: 1 },
        { id: y, scopes: [A], created_at: 2 },
        { id: elsewhere, scopes: [B], created_at: 3 },
        { id: gone, scopes: [A], created_at: 4, deleted: true },
      ],
      (db) => {
        edge(db, x, y, "relates_to");
        // Soft-deleted between imported things: kept as it is.
        edge(db, x, y, "blocks", true);
        edge(db, x, elsewhere, "blocks");
        edge(db, elsewhere, y, "blocks", true);
        edge(db, gone, x, "child_of");
      },
    );
    const result = await importInto(dir, "alpha", [A], path);
    assert.deepStrictEqual(result.dropped, [
      { type: "child_of", source: gone, target: x, outside: gone, deleted: false },
      { type: "blocks", source: x, target: elsewhere, outside: elsewhere, deleted: false },
      { type: "blocks", source: elsewhere, target: y, outside: elsewhere, deleted: true },
    ]);
    assert.deepStrictEqual(
      query(
        dir,
        "alpha",
        `SELECT source_id, target_id, type, deleted_at IS NOT NULL AS deleted FROM edges ORDER BY type`,
      ),
      [
        { source_id: 1, target_id: 2, type: "blocks", deleted: 1 },
        { source_id: 1, target_id: 2, type: "relates_to", deleted: 0 },
      ],
    );
  });

  it("leaves out a Go property named thing_oid, and lists it", async () => {
    const dir = await tempDir();
    const x = goId("x");
    const path = writeSnapshot(dir, [{ id: x, scopes: [A], created_at: 1 }], (db) => {
      const property = db.prepare(
        `INSERT INTO properties (thing_id, key, value, updated_at) VALUES (?, ?, ?, 1)`,
      );
      property.run(x, "thing_oid", '"something else"');
      property.run(x, "kept", "1");
    });
    const result = await importInto(dir, "alpha", [A], path);
    assert.deepStrictEqual(result.skippedProperties, [
      { old_id: x, id: 1, key: "thing_oid", value: '"something else"', deleted: false },
    ]);
    assert.deepStrictEqual(query(dir, "alpha", `SELECT key, value FROM properties ORDER BY key`), [
      { key: "kept", value: "1" },
      { key: "thing_oid", value: JSON.stringify(x) },
    ]);
  });
});
