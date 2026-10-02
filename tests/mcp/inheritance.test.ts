import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { createClient, type MCPClient } from "./client.js";
import { startServer, type TestServer } from "./launcher.js";
import { expectIDs, link, note, plan, show, task, type ID } from "./frontier-fixtures.js";

let server: TestServer;
let client: MCPClient;
beforeAll(async () => {
  server = await startServer();
  client = createClient(server.url, server.project);
});
afterAll(async () => {
  await server?.stop();
});

describe("show inherited context", () => {
  test("plan bodies and comments reach direct children and grandchildren; siblings are separate from context", async () => {
    const root = await plan(
      client,
      "inherited root",
      "approved",
      "Canonical root context\nKeep this constraint.",
    );
    const nested = await plan(client, "inherited nested plan", "approved", "Nested plan context");
    await link(client, nested.id, root.id);
    const sibling = await task(client, "root sibling", root.id);
    const middle = await task(client, "inherited middle task", nested.id);
    await client.tool("update", { id: middle.id, body: "Task context also inherits" });
    const leaf = await task(client, "inherited grandchild", middle.id);
    const rootComment = await client.tool<{ id: ID }>("comment", {
      id: root.id,
      body: "Root decision",
    });
    const nestedComment = await client.tool<{ id: ID }>("comment", {
      id: nested.id,
      body: "Nested decision",
    });
    const ownComment = await client.tool<{ id: ID }>("comment", {
      id: leaf.id,
      body: "Leaf observation",
    });
    const direct = await show(client, nested.id);
    expect(direct.inherited_context).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: root.id, body: root.body }),
        expect.objectContaining({
          comment_id: rootComment.id,
          thing_id: root.id,
          body: "Root decision",
          kind: "comment",
        }),
      ]),
    );
    expectIDs(direct.siblings!, [sibling.id]);
    const shown = await show(client, leaf.id);
    expect(shown.inherited_context).toHaveLength(5);
    expect(shown.inherited_context).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: root.id, body: root.body }),
        expect.objectContaining({ id: nested.id, body: nested.body }),
        expect.objectContaining({ id: middle.id, body: "Task context also inherits" }),
        expect.objectContaining({
          comment_id: rootComment.id,
          thing_id: root.id,
          body: "Root decision",
          kind: "comment",
        }),
        expect.objectContaining({
          comment_id: nestedComment.id,
          thing_id: nested.id,
          body: "Nested decision",
          kind: "comment",
        }),
      ]),
    );
    expect(shown.comments).toEqual([
      expect.objectContaining({ id: ownComment.id, body: "Leaf observation" }),
    ]);
    expect(
      shown.inherited_context!.some(
        (entry) => "comment_id" in entry && entry.comment_id === ownComment.id,
      ),
    ).toBe(false);
    const top = await show(client, root.id);
    expect(top.inherited_context ?? []).toEqual([]);
    expect(top.siblings ?? []).toEqual([]);
    expect(top.comments).toEqual([
      expect.objectContaining({ id: rootComment.id, body: "Root decision" }),
    ]);
  });

  test("only child_of inherits; unrelated edges do not, and a shared ancestor is included once", async () => {
    const root = await plan(client, "shared context root", "approved", "Shared ancestor body");
    const left = await note(client, "left context branch", root.id);
    const right = await note(client, "right context branch", root.id);
    const shared = await note(client, "shared context child", left.id);
    await link(client, shared.id, right.id);
    const rootComment = await client.tool<{ id: ID }>("comment", {
      id: root.id,
      body: "Shared ancestor decision",
    });
    const inherited = (await show(client, shared.id)).inherited_context!;
    expect(inherited.filter((entry) => "id" in entry && entry.id === root.id)).toEqual([
      expect.objectContaining({ body: root.body }),
    ]);
    expect(
      inherited.filter((entry) => "comment_id" in entry && entry.comment_id === rootComment.id),
    ).toEqual([expect.objectContaining({ body: "Shared ancestor decision" })]);
    const tangential = await note(client, "non-inheriting edge");
    for (const type of ["relates_to", "blocks", "duplicate_of", "supersedes"]) {
      await link(client, tangential.id, root.id, type);
    }
    const shown = await show(client, tangential.id);
    expect(shown.inherited_context ?? []).toEqual([]);
    expect(shown.siblings ?? []).toEqual([]);
  });
});
