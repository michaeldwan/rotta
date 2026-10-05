import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { createClient, type MCPClient } from "./client.js";
import { hosted } from "./hosted.js";
import { startServer, type TestServer } from "./launcher.js";
import {
  link,
  note,
  plan,
  show,
  task,
  type ID,
  type ShowResult,
  type Thing,
} from "./frontier-fixtures.js";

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

/**
 * Stores a summary of a thing's contents as they are now, as a generator would
 * save one: no tool writes summaries, so it goes into the store directly.
 */
function saveSummary(id: ID, text: string) {
  const db = new DatabaseSync(join(server.store, "projects", `${server.project}.db`), {
    timeout: 5_000,
  });
  try {
    db.prepare(
      `INSERT INTO summaries (thing_id, text, source_digest, generated_by, generated_at)
       SELECT id, ?, content_digest, 'test', ? FROM things WHERE id = ?`,
    ).run(text, Date.now(), Number(id));
  } finally {
    db.close();
  }
}

// Summaries are saved into the store's file, which a hosted store has none of.
describe.skipIf(hosted)("summaries", () => {
  test("ancestors, edge entries, and list, tree and ready rows carry a summary while it is current, else null", async () => {
    const top = await plan(client, "summarized top plan", "approved", "Top plan context");
    const child = await task(client, "summarized child task", top.id);
    saveSummary(top.id, "The top plan in brief");

    const shown = await showMany([child.id]);
    expect(shown.ancestors![0].summary).toBe("The top plan in brief");
    expect(shown.items[0].edges!.outgoing!.child_of).toEqual([
      expect.objectContaining({ id: top.id, summary: "The top plan in brief" }),
    ]);
    const listed = await client.tool<{ items: Thing[] }>("list", {
      filter: { search: "summarized" },
    });
    expect(listed.items.map((item) => [item.id, item.summary])).toEqual([
      [top.id, "The top plan in brief"],
      [child.id, null],
    ]);
    const tree = await client.tool<{ items: Thing[] }>("tree", { ids: [top.id] });
    expect(tree.items[0].summary).toBe("The top plan in brief");
    expect(tree.items[0].children![0].summary).toBeNull();
    saveSummary(child.id, "The child task in brief");
    const ready = await client.tool<{ items: Thing[] }>("ready", { targets: [top.id] });
    expect(ready.items.map((item) => [item.id, item.summary])).toEqual([
      [child.id, "The child task in brief"],
    ]);

    await client.tool("update", { id: top.id, body: "Top plan context, revised" });
    expect((await showMany([child.id])).ancestors![0].summary).toBeNull();
  });

  test("the thing itself comes in full, with its own summary only when named", async () => {
    const top = await plan(client, "self-summarized plan", "approved", "Own context");
    await task(client, "self-summarized child", top.id);
    saveSummary(top.id, "Own context in brief");
    expect(await show(client, top.id)).not.toHaveProperty("summary");
    const fields = ["body", "goals", "summary"];
    const shown = (await showMany([top.id], { fields })).items[0];
    expect(shown).toMatchObject({
      body: "Own context",
      goals: [expect.objectContaining({ outcome: top.goals![0].outcome })],
      summary: "Own context in brief",
    });

    await client.tool("update", { id: top.id, body: "Own context, revised" });
    const narrowed = await showMany([top.id], { fields: ["id", "summary"] });
    expect(narrowed).toEqual({ items: [{ id: top.id, summary: null }] });
  });
});
