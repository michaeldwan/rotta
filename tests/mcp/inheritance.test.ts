import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { createClient, type MCPClient } from "./client.js";
import { startServer, type TestServer } from "./launcher.js";
import { link, note, plan, show, task, type ID, type ShowResult } from "./frontier-fixtures.js";

let server: TestServer;
let client: MCPClient;
beforeAll(async () => {
  server = await startServer();
  client = createClient(server.url, server.project);
});
afterAll(async () => {
  await server?.stop();
});

const showMany = (ids: ID[], extra: Record<string, unknown> = {}) =>
  client.tool<ShowResult>("show", { ids, ...extra });

describe("show ancestors", () => {
  test("two tasks under a nested plan get each plan once, with its summary and children", async () => {
    const top = await plan(client, "ancestors top plan", "approved", "Top plan context");
    const nested = await plan(client, "ancestors nested plan", "approved", "Nested plan context");
    await link(client, nested.id, top.id);
    const first = await task(client, "ancestors first task", nested.id);
    const second = await task(client, "ancestors second task", nested.id);
    await client.tool("add_comment", { id: top.id, body: "Top decision" });

    const result = await showMany([first.id, second.id]);
    expect(result.items.map((item) => item.ancestor_ids)).toEqual([
      [nested.id, top.id],
      [nested.id, top.id],
    ]);
    expect(result.items.map((item) => item.parent_ids)).toEqual([[nested.id], [nested.id]]);
    expect(result.items[0]).not.toHaveProperty("inherited_context");
    expect(result.items[0]).not.toHaveProperty("siblings");
    expect(result.ancestors).toEqual([
      {
        id: nested.id,
        title: nested.title,
        type: "plan",
        status: "open",
        summary: null,
        children: [
          { id: first.id, title: first.title, status: "open" },
          { id: second.id, title: second.title, status: "open" },
        ],
      },
      {
        id: top.id,
        title: top.title,
        type: "plan",
        status: "open",
        summary: null,
        children: [{ id: nested.id, title: nested.title, status: "open" }],
      },
    ]);
  });

  test("an implementer that shows its id, then its ancestor_ids, reads the plan's body and comments", async () => {
    const parent = await plan(client, "implementing plan", "approved", "Use a single table.");
    await client.tool("add_comment", { id: parent.id, body: "Keep the old column." });
    const work = await task(client, "implementing task", parent.id);

    // The calls prime/implementing.md describes.
    const own = await showMany([work.id]);
    const ancestorIds = own.items[0].ancestor_ids!;
    expect(ancestorIds).toEqual([parent.id]);
    const above = await showMany(ancestorIds);
    expect(above.items[0]).toMatchObject({
      id: parent.id,
      body: "Use a single table.",
      comments: [expect.objectContaining({ body: "Keep the old column." })],
    });
  });

  test("a top-level thing has no ancestors; fields without ancestor_ids send none", async () => {
    const root = await plan(client, "ancestors lone plan", "approved", "Lone context");
    const child = await task(client, "ancestors lone child", root.id);
    const top = await showMany([root.id]);
    expect(top.items[0]).not.toHaveProperty("ancestor_ids");
    expect(top).not.toHaveProperty("ancestors");
    const narrowed = await showMany([child.id], { fields: ["id", "parent_ids"] });
    expect(narrowed).toEqual({ items: [{ id: child.id, parent_ids: [root.id] }] });
  });

  test("only child_of makes an ancestor, and one reached two ways is sent once", async () => {
    const root = await plan(client, "shared ancestor root", "approved", "Shared ancestor body");
    const left = await note(client, "left ancestor branch", root.id);
    const right = await note(client, "right ancestor branch", root.id);
    const shared = await note(client, "shared ancestor child", left.id);
    await link(client, shared.id, right.id);
    const result = await showMany([shared.id]);
    expect(result.items[0].ancestor_ids).toEqual([left.id, right.id, root.id]);
    expect(result.ancestors!.filter((a) => a.id === root.id)).toHaveLength(1);
    const tangential = await note(client, "non-inheriting edge");
    for (const type of ["relates_to", "blocks", "duplicate_of", "supersedes"]) {
      await link(client, tangential.id, root.id, type);
    }
    const shown = await show(client, tangential.id);
    expect(shown).not.toHaveProperty("ancestor_ids");
    expect(shown).not.toHaveProperty("parent_ids");
  });
});
