import { layerApp } from "@things/server";
import { Effect, Layer } from "effect";
import { HttpRouter } from "effect/http";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, assert, beforeEach, describe, it } from "vitest";
import { layerPrimeText } from "../src/primeText.ts";
import { layerProjectDatabase } from "../src/ProjectDatabase.ts";
import { layerOwnerIdentity, layerStoreDirectory } from "../src/StoreDirectory.ts";

// A project database a newer build migrated, served in process: the server
// refuses it and says why, and leaves the file as it found it.

type Json = Record<string, any>; // oxlint-disable-line typescript/no-explicit-any

let dir: string;
let database: string;
let handler: (request: Request) => Promise<Response>;
let dispose: () => Promise<void>;

const schema = () => {
  const db = new DatabaseSync(database);
  try {
    return db.prepare("SELECT type, name, sql FROM sqlite_schema ORDER BY name").all();
  } finally {
    db.close();
  }
};

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "things-newer-"));
  await mkdir(join(dir, "projects"));
  await writeFile(join(dir, "config.json"), JSON.stringify({ owner: "md" }));
  database = join(dir, "projects", "things.db");
  await Effect.runPromise(
    Layer.build(layerProjectDatabase(database, join(dir, "backups", "things"))).pipe(Effect.scoped),
  );
  // What a newer build leaves: a migration this build doesn't have, and a view
  // definition it doesn't know.
  const db = new DatabaseSync(database);
  db.exec(`
    INSERT INTO effect_sql_migrations (migration_id, name) VALUES (5, 'future');
    DROP VIEW frontier_reasons;
    CREATE VIEW frontier_reasons AS SELECT 1 AS thing_id;
  `);
  db.close();

  const app = layerApp({ version: "test", store: { path: dir, live: false } }).pipe(
    Layer.provideMerge(
      Layer.mergeAll(layerStoreDirectory(dir), layerOwnerIdentity(dir), layerPrimeText),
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

describe("a project database a newer build migrated", () => {
  it("is refused on MCP and the dashboard API, naming both migrations, and left unchanged", async () => {
    const before = schema();

    const response = await handler(
      new Request("http://127.0.0.1/mcp", {
        method: "POST",
        headers: {
          "x-things-project": "things",
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "mcp-protocol-version": "2026-07-28",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "server/discover", params: {} }),
      }),
    );
    const body = (await response.json()) as Json;
    assert.strictEqual(response.status, 500);
    assert.strictEqual(body.code, "internal");
    assert.include(body.error, "migration 5");
    assert.include(body.error, "latest migration 4");

    const api = await handler(new Request("http://127.0.0.1/things/-/api/forest"));
    assert.strictEqual(api.status, 500);
    // The plain message, the same one MCP gives, not a stringified Cause.
    assert.deepStrictEqual(await api.json(), { error: body.error, code: "internal" });

    assert.deepStrictEqual(schema(), before);
  });
});
