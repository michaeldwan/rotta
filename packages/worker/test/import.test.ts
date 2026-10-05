// Loading a new hosted project from a local database's snapshot (POST
// /_/import): the import creates the project as a first write does, the rows
// land as they were, BLOBs included, and the import is refused unless the
// project has no things and the snapshot is at this build's migrations.
import { Directory } from "@things/core";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import type { Snapshot } from "../src/snapshot.ts";
import { env } from "cloudflare:workers";
import {
  changesOf,
  listed,
  onDirectory,
  origin,
  request,
  snapshot,
  storedTables,
  tool,
  toolResult,
} from "./helpers.ts";

const imp = { browser: "imp@example.com" };

const importInto = (project: string, body: Snapshot) =>
  request("POST", "/_/import", imp, { project, snapshot: body });

describe("importing a snapshot", () => {
  it("creates the project and loads the rows as they were, BLOBs and counters included", async () => {
    const response = await importInto("moved", snapshot());
    expect(response.status, await response.clone().text()).toBe(200);
    expect(await response.json()).toEqual({
      project: "moved",
      imported: { counters: 1, actors: 1, things: 1, summaries: 1 },
    });
    expect(await listed(imp)).toContainEqual({ project: "moved", aliases: [] });
    const shown = await toolResult<{ items: Array<{ title: string; summary: string | null }> }>(
      await tool(imp, "moved", "show", { ids: [7], fields: ["title", "summary"] }),
    );
    // The summary reads as current only if its digest matches the thing's byte for byte.
    expect(shown.items[0]).toEqual({
      title: "Imported plan",
      summary: "The imported plan in brief",
    });
    const next = await toolResult<{ id: number }>(
      await tool(imp, "moved", "create", { title: "after the import" }),
    );
    expect(next.id).toBe(8);
  });

  it("sends an open dashboard the new data version", async () => {
    // Straight to the object: the Worker sends a page's socket on only once
    // the project exists.
    const changes = changesOf(
      await env.Project.getByName("watched").fetch(
        new Request(`${origin}/watched/-/api/changes`, { headers: { upgrade: "websocket" } }),
      ),
    );
    const before = await changes.next();
    const response = await importInto("watched", snapshot());
    expect(response.status, await response.clone().text()).toBe(200);
    expect(await changes.next()).toBeGreaterThan(before);
    changes.socket.close(1000);
  });

  it("refuses a project that already has things", async () => {
    await toolResult(await tool(imp, "full", "create", { title: "already here" }));
    const response = await importInto("full", snapshot());
    expect(response.status).toBe(409);
    expect(await response.text()).toContain("already has things");
  });

  it("refuses a snapshot at other migrations, or with tables it doesn't know", async () => {
    const older = await importInto("empty", snapshot({ migrations: [[1, "init"]] }));
    expect(older.status).toBe(409);
    expect(await older.text()).toContain("migrations");
    const unknown = await importInto(
      "empty",
      snapshot({ tables: { ...snapshot().tables, extra: { columns: ["x"], rows: [[1]] } } }),
    );
    expect(unknown.status).toBe(409);
    expect(await unknown.text()).toContain("unknown tables");
    // Neither refusal left anything behind.
    expect((await importInto("empty", snapshot())).status).toBe(200);
  });

  it("refuses a snapshot whose rows don't load, leaving no project behind", async () => {
    const response = await importInto(
      "broken",
      snapshot({
        tables: {
          ...snapshot().tables,
          things: { columns: ["id", "no_such_column"], rows: [[1, "x"]] },
        },
      }),
    );
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ code: "validation" });
    expect((await listed(imp)).map((entry) => entry.project)).not.toContain("broken");
    expect(await storedTables("broken")).toEqual([]);
    expect((await importInto("broken", snapshot())).status).toBe(200);
  });

  it("is refused when a project in another case registered since the Worker resolved the name", async () => {
    await onDirectory(Directory.registerProject("Cased"));
    // Straight to the object, as a request that resolved "cased" before
    // "Cased" registered would arrive.
    const imported = await env.Project.getByName("cased").importSnapshot(snapshot());
    expect(imported).toMatchObject({ refused: { status: 409, code: "conflict" } });
    expect(await storedTables("cased")).toEqual([]);
    expect((await listed(imp)).map((entry) => entry.project)).toContain("Cased");
  });

  it("imports into the project an alias names", async () => {
    await onDirectory(
      Effect.andThen(Directory.registerProject("aliased"), Directory.addAlias("aliased", "al")),
    );
    const response = await importInto("AL", snapshot());
    expect(response.status, await response.clone().text()).toBe(200);
    expect(await response.json()).toMatchObject({ project: "aliased" });
  });
});
