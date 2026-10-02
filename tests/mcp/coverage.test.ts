import { setTimeout as delay } from "node:timers/promises";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { createClient, type MCPClient } from "./client.js";
import { startServer, type TestServer } from "./launcher.js";
import {
  createThing,
  goal,
  parent,
  parents,
  refuse,
  showThing,
  type Comment,
  type ID,
  type Items,
  type Thing,
  type Tree,
} from "./lifecycle-fixtures.js";

let server: TestServer;
let client: MCPClient;
beforeAll(async () => {
  server = await startServer();
  client = createClient(server.url, server.project);
});
afterAll(async () => {
  await server?.stop();
});

async function missingID(): Promise<ID> {
  const thing = await createThing(client, "MCP coverage deleted target");
  await client.tool("delete", { id: thing.id });
  return thing.id;
}

async function approvedPlan(title: string) {
  const plan = await createThing(client, title, { goals: [goal] });
  await client.tool("update", {
    id: plan.id,
    goals: [{ id: plan.goals![0].id, stamp: { verdict: "approved" } }],
  });
  return plan;
}

describe("remaining txtar and reference contracts over MCP", () => {
  test("mixed apply projections select each result type, including explicit union fields and effects", async () => {
    for (const fields of [undefined, "slim", "all", "id,title,source_id"]) {
      const result = await client.tool<Items<Record<string, unknown>>>("apply", {
        ...(fields === undefined ? {} : { fields }),
        ops: [
          { op: "new", ref: "$p", title: "MCP coverage projected parent" },
          { op: "new", ref: "$c", title: "MCP coverage projected child" },
          { op: "link", source: "$c", target: "$p", type: "child_of" },
        ],
      });
      expect(result.items).toHaveLength(3);
      const [p, c, edge] = result.items;
      expect(p.id).toBeDefined();
      expect(c.id).toBeDefined();
      expect(edge).not.toHaveProperty("effects");
      if (fields === "id,title,source_id") {
        expect(p).toEqual({ id: p.id, title: "MCP coverage projected parent" });
        expect(c).toEqual({ id: c.id, title: "MCP coverage projected child" });
        expect(edge).toEqual({ source_id: c.id });
      } else {
        expect(edge).toMatchObject({ source_id: c.id, target_id: p.id, type: "child_of" });
        if (fields === "slim") {
          expect(Object.keys(p).sort()).toEqual(["id", "status", "title"]);
          expect(Object.keys(edge).sort()).toEqual(["source_id", "target_id", "type"]);
        } else if (fields === "all") {
          expect(p).toMatchObject({ body: "", created_at: expect.any(String) });
          expect(edge).toMatchObject({
            created_at: expect.any(String),
            created_by: expect.any(String),
          });
        } else {
          expect(p.frontier).toBe("open");
          expect(p).not.toHaveProperty("body");
          expect(p).not.toHaveProperty("created_at");
          expect(edge).toMatchObject({
            updated_at: expect.any(String),
            updated_by: expect.any(String),
          });
          expect(edge).not.toHaveProperty("created_at");
        }
      }
    }
    const { items } = await client.tool<Items<Record<string, unknown>>>("apply", {
      fields: "effects",
      ops: [
        { op: "new", ref: "$p", title: "MCP coverage effects parent", type: "plan" },
        { op: "new", ref: "$c", title: "MCP coverage effects child", type: "task" },
        { op: "link", source: "$c", target: "$p", type: "child_of" },
        { op: "update", id: "$p", status: "canceled", message: "drop work" },
      ],
    });
    expect(items).toHaveLength(4);
    expect(Object.keys(items[3])).toEqual(["effects"]);
    expect(items[3].effects).toEqual([
      expect.objectContaining({
        relation: "cascaded_descendant",
        record: expect.objectContaining({
          title: "MCP coverage effects child",
          status: "canceled",
          type: "task",
        }),
      }),
    ]);
  });

  test("edge and comment mutations honor default, slim, all and explicit projections", async () => {
    const a = await createThing(client, "MCP coverage edge source");
    const b = await createThing(client, "MCP coverage edge target");
    const args = { source: a.id, target: b.id, type: "relates_to" };
    const actor = { name: "pi", version: "coverage-projections" };
    const edge = await client.tool("link", args, actor);
    expect(edge).not.toHaveProperty("effects");
    expect(edge).toMatchObject({
      source_id: a.id,
      target_id: b.id,
      type: "relates_to",
      updated_by: `${actor.name}/${actor.version}`,
      updated_at: expect.any(String),
    });
    expect(edge).not.toHaveProperty("created_at");
    expect(await client.tool("unlink", { ...args, fields: "slim" })).toEqual({
      source_id: a.id,
      target_id: b.id,
      type: "relates_to",
    });
    const full = await client.tool("link", { ...args, fields: "all" }, actor);
    expect(full).toMatchObject({
      created_by: `${actor.name}/${actor.version}`,
      created_at: expect.any(String),
    });
    expect(await client.tool("unlink", { ...args, fields: "source_id,type" })).toEqual({
      source_id: a.id,
      type: "relates_to",
    });
    await refuse(client, "link", { ...args, fields: "bogus" });
    expect((await showThing(client, a.id)).edges).toBeUndefined();
    for (const fields of ["slim", "id,thing_id,body"]) {
      const comment = await client.tool<Comment>("comment", {
        id: a.id,
        body: "MCP coverage projected comment",
        fields,
      });
      expect(comment.id).toBeDefined();
      expect(comment).toEqual({
        id: comment.id,
        thing_id: a.id,
        body: "MCP coverage projected comment",
      });
    }
    const comment = await client.tool<Comment>(
      "comment",
      { id: a.id, body: "MCP coverage default comment" },
      actor,
    );
    expect(comment).toMatchObject({
      thing_id: a.id,
      body: "MCP coverage default comment",
      created_by: `${actor.name}/${actor.version}`,
      created_at: expect.any(String),
    });
  });

  test("ready projects outgoing edges and unblocks, while list and ready omit comments", async () => {
    const a = await approvedPlan("MCP coverage ready projection");
    const b = await createThing(client, "MCP coverage related note");
    await client.tool("link", { source: a.id, target: b.id, type: "relates_to" });
    await client.tool("comment", { id: a.id, body: "MCP coverage readiness comment" });
    const projected = await client.tool<Items<Thing>>("ready", {
      targets: [a.id],
      fields: "id,title,edges.outgoing",
    });
    expect(projected.items).toEqual([
      expect.objectContaining({
        id: a.id,
        edges: { outgoing: { relates_to: [expect.objectContaining({ id: b.id })] } },
      }),
    ]);
    expect(projected.items[0]).not.toHaveProperty("status");
    const defaults = await client.tool<Items<Thing>>("ready", { targets: [a.id] });
    expect(defaults.items).toEqual([
      expect.objectContaining({ id: a.id, frontier: "ready", type: "plan", unblocks: 0 }),
    ]);
    expect(defaults.items[0]).not.toHaveProperty("properties");
    expect(await client.tool("ready", { targets: [a.id], fields: "slim" })).toEqual({
      items: [{ id: a.id, title: a.title, status: "open" }],
    });
    expect(await client.tool("ready", { targets: [a.id], fields: "id,unblocks" })).toEqual({
      items: [{ id: a.id, unblocks: 0 }],
    });
    await refuse(client, "ready", { targets: [a.id], fields: "compact" });
    for (const tool of ["list", "ready"]) {
      const rows = await client.tool<Items<Thing>>(tool, {
        ...(tool === "ready" ? { targets: [a.id] } : {}),
        fields: "all",
      });
      expect(rows.items.some((row) => row.id === a.id)).toBe(true);
      for (const row of rows.items) expect(row).not.toHaveProperty("comments");
    }
  });

  test("inherited comments retain provenance and disappear after an apply removal; body entries stay plain", async () => {
    const root = await createThing(client, "MCP coverage inheritance home", {
      body: "MCP coverage ancestor body",
    });
    const leaf = await createThing(client, "MCP coverage inheritance leaf");
    await parent(client, leaf.id, root.id);
    const actor = { name: "pi", version: "coverage-context" };
    const comment = await client.tool<Comment>(
      "comment",
      { id: root.id, body: "MCP coverage removable inherited guidance" },
      actor,
    );
    const context = async () =>
      (
        await client.tool<Items<{ inherited_context: Record<string, unknown>[] }>>("show", {
          ids: [leaf.id],
          fields: "inherited_context",
        })
      ).items[0].inherited_context;
    const inherited = await context();
    expect(inherited).toHaveLength(2);
    expect(inherited).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: root.id, title: root.title, body: root.body }),
        expect.objectContaining({
          comment_id: comment.id,
          thing_id: root.id,
          kind: "comment",
          body: comment.body,
          created_by: `${actor.name}/${actor.version}`,
          created_at: comment.created_at,
        }),
      ]),
    );
    const body = inherited.find((entry) => entry.id === root.id)!;
    expect(body).not.toHaveProperty("kind");
    expect(body).not.toHaveProperty("created_by");
    // id only ever names a thing; a comment entry names its comment and ancestor apart.
    const commentEntry = inherited.find((entry) => entry.kind === "comment")!;
    expect(commentEntry).not.toHaveProperty("id");
    await client.tool("apply", {
      ops: [{ op: "update", id: root.id, comments: [{ id: comment.id, remove: true }] }],
    });
    expect((await showThing(client, root.id)).comments ?? []).toEqual([]);
    expect(await context()).toEqual([
      expect.objectContaining({ id: root.id, title: root.title, body: root.body }),
    ]);
  });

  test("apply enforces create validation and rolls back close gates and final type invariants", async () => {
    const before = await client.tool("list", { fields: "id" });
    for (const patch of [
      { status: "planned" },
      { status: "submitted" },
      { status: null },
      { status: "canceled" },
      { properties: { status: "hidden" } },
    ]) {
      await refuse(client, "apply", {
        ops: [{ op: "new", title: "MCP coverage invalid apply create", ...patch }],
      });
      expect(await client.tool("list", { fields: "id" })).toEqual(before);
    }
    await refuse(
      client,
      "apply",
      {
        ops: [
          { op: "new", title: "MCP coverage apply goals on note", type: "note", goals: [goal] },
        ],
      },
      "goals_require_plan",
    );
    await refuse(
      client,
      "apply",
      {
        ops: [
          { op: "new", ref: "$p", title: "MCP coverage refused close parent" },
          { op: "new", ref: "$c", title: "MCP coverage refused close child" },
          { op: "link", source: "$c", target: "$p", type: "child_of" },
          { op: "update", id: "$p", status: "done", message: "too early" },
        ],
      },
      "open_descendants",
    );
    await refuse(
      client,
      "apply",
      {
        ops: [
          { op: "new", title: "MCP coverage orphan batch plan", type: "plan" },
          { op: "new", title: "MCP coverage orphan batch task", type: "task" },
        ],
      },
      "task_parent_required",
    );
    expect(await client.tool("list", { fields: "id" })).toEqual(before);
    const result = await client.tool<Items<Thing>>("apply", {
      ops: [
        { op: "new", ref: "$p", title: "MCP coverage final-state parent", type: "plan" },
        { op: "new", ref: "$t", title: "MCP coverage final-state task", type: "task" },
        { op: "link", source: "$t", target: "$p", type: "child_of" },
        { op: "update", id: "$t", type: "note" },
        { op: "unlink", source: "$t", target: "$p", type: "child_of" },
      ],
    });
    expect((await showThing(client, result.items[1].id)).type).toBe("note");
    expect(await parents(client, result.items[1].id)).toEqual([]);
  });

  test("goal ownership and blank verification with a forward stamp refuse atomically", async () => {
    const own = await createThing(client, "MCP coverage goal validation home", { goals: [goal] });
    // Goal ids number within their plan, so name a goal of `other` that `own` doesn't have.
    const other = await createThing(client, "MCP coverage foreign goal home", {
      goals: [goal, goal],
    });
    const before = await showThing(client, own.id);
    for (const goals of [
      [{ id: other.goals![1].id, outcome: "foreign edit" }],
      [{ id: own.goals![0].id, verification: " ", stamp: { verdict: "approved" } }],
    ]) {
      await refuse(client, "update", { id: own.id, title: "must roll back", goals });
      expect(await showThing(client, own.id)).toEqual(before);
    }
    for (const status of ["planned", "submitted"]) {
      await refuse(client, "apply", { ops: [{ op: "update", id: own.id, status }] });
      expect(await showThing(client, own.id)).toEqual(before);
    }
  });

  test("new and delete validate selectors before writes and delete projects the pre-deletion row", async () => {
    const before = await client.tool("list", { fields: "id" });
    for (const fields of ["compact", "bogus"]) {
      await refuse(client, "new", { title: "MCP coverage invalid create projection", fields });
      expect(await client.tool("list", { fields: "id" })).toEqual(before);
    }
    const full = await createThing(client, "MCP coverage delete full row", {
      body: "retained snapshot body",
    });
    await refuse(client, "delete", { id: full.id, fields: "compact" });
    expect((await showThing(client, full.id)).body).toBe(full.body);
    const snapshot = await client.tool<Thing>("delete", { id: full.id, fields: "all" });
    expect(snapshot).toMatchObject({ id: full.id, body: full.body, created_at: full.created_at });
    const slim = await createThing(client, "MCP coverage delete slim row");
    expect(await client.tool("delete", { id: slim.id, fields: "slim" })).toEqual({
      id: slim.id,
      title: slim.title,
      status: "open",
    });
    for (const thing of [full, slim])
      await refuse(client, "show", { ids: [thing.id] }, "not_found");
  });

  test("apply resolves both reparent destinations as refs and rolls back a sweep on a later failure", async () => {
    const old = await createThing(client, "MCP coverage original parent", { type: "plan" });
    const step = await createThing(client, "MCP coverage movable step");
    await client.tool("update", { id: step.id, type: "task", reparent_to: old.id });
    const moved = await client.tool<Items<Thing>>("apply", {
      ops: [
        { op: "new", ref: "$p", title: "MCP coverage ref destination", type: "plan" },
        { op: "update", id: step.id, reparent_to: "$p" },
      ],
    });
    expect(await parents(client, step.id)).toEqual([moved.items[0].id]);
    const member = await createThing(client, "MCP coverage sweep member", { goals: [goal] });
    await client.tool("update", {
      id: member.id,
      goals: [{ id: member.goals![0].id, stamp: { verdict: "achieved" } }],
    });
    await parent(client, member.id, old.id);
    const note = await createThing(client, "MCP coverage swept discovery");
    await parent(client, note.id, member.id);
    const missing = await missingID();
    const before = await showThing(client, member.id);
    await refuse(
      client,
      "apply",
      {
        ops: [
          {
            op: "update",
            id: member.id,
            status: "done",
            message: "accepted",
            reparent_notes_to: old.id,
          },
          { op: "update", id: missing, body: "cannot land" },
        ],
      },
      "not_found",
    );
    expect(await showThing(client, member.id)).toEqual(before);
    expect(await parents(client, note.id)).toEqual([member.id]);
    const swept = await client.tool<Items<Thing>>("apply", {
      fields: "all",
      ops: [
        { op: "new", ref: "$wrapper", title: "MCP coverage sweep ref wrapper", type: "plan" },
        { op: "link", source: old.id, target: "$wrapper", type: "child_of" },
        {
          op: "update",
          id: member.id,
          status: "done",
          message: "accepted",
          reparent_notes_to: "$wrapper",
        },
      ],
    });
    expect(swept.items[2]).toMatchObject({ id: member.id, status: "done" });
    expect(swept.items[2].effects).toEqual([
      expect.objectContaining({
        relation: "reparented_note",
        record: expect.objectContaining({
          id: note.id,
          linked_to: swept.items[0].id,
          removed_parents: [member.id],
        }),
      }),
    ]);
    expect(await parents(client, note.id)).toEqual([swept.items[0].id]);
  });

  test("a mistaken note-review unlink rolls back the preceding association", async () => {
    const root = await createThing(client, "MCP coverage review root", { type: "plan" });
    const outer = await createThing(client, "MCP coverage outer review");
    const inner = await createThing(client, "MCP coverage inner review");
    await parent(client, outer.id, root.id);
    await parent(client, inner.id, outer.id);
    await refuse(
      client,
      "apply",
      {
        ops: [
          { op: "link", source: inner.id, target: root.id, type: "relates_to" },
          { op: "unlink", source: inner.id, target: root.id, type: "child_of" },
        ],
      },
      "not_found",
    );
    const shown = await showThing(client, inner.id);
    expect(shown.edges?.outgoing?.child_of).toEqual([expect.objectContaining({ id: outer.id })]);
    expect(shown.edges?.outgoing?.relates_to ?? []).toEqual([]);
  });

  test("cancel cascades work with transition comments, preserves shared work, and leaves notes for review", async () => {
    const root = await createThing(client, "MCP coverage cancel parent", { type: "plan" });
    const outside = await createThing(client, "MCP coverage outside parent", { type: "plan" });
    const child = await createThing(client, "MCP coverage canceled child");
    const shared = await createThing(client, "MCP coverage shared work");
    const note = await createThing(client, "MCP coverage retained discovery");
    for (const thing of [child, shared, note]) await parent(client, thing.id, root.id);
    await parent(client, shared.id, outside.id);
    for (const thing of [child, shared])
      await client.tool("update", { id: thing.id, type: "task" });
    await client.tool("claim", { ids: [child.id] });
    const canceled = await client.tool<Thing>("update", {
      id: root.id,
      status: "canceled",
      message: "drop work",
      fields: "effects",
    });
    expect(canceled.effects).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          relation: "cascaded_descendant",
          record: expect.objectContaining({ id: child.id }),
        }),
        expect.objectContaining({
          relation: "preserved_boundary",
          record: expect.objectContaining({ id: shared.id }),
        }),
      ]),
    );
    const shown = await showThing(client, child.id);
    expect(shown.status).toBe("canceled");
    expect(shown.comments).toEqual([
      expect.objectContaining({
        body: expect.any(String),
        from_status: "open",
        to_status: "canceled",
      }),
    ]);
    expect(shown.comments![0].body.trim()).not.toBe("");
    const claimed = await client.tool<Items<{ claimed?: boolean }>>("show", {
      ids: [child.id],
      fields: "claimed",
    });
    expect(claimed.items[0].claimed ?? false).toBe(false);
    expect((await showThing(client, shared.id)).status).toBe("open");
    expect((await showThing(client, note.id)).status).toBe("open");
    expect(await parents(client, note.id)).toEqual([root.id]);
  });

  test("tree sorts equal-type siblings by newest subtree activity and derives a blocked descendant", async () => {
    const root = await createThing(client, "MCP coverage ordered tree");
    const a = await createThing(client, "MCP coverage ordered a");
    const b = await createThing(client, "MCP coverage ordered b");
    const c = await createThing(client, "MCP coverage ordered c");
    for (const thing of [a, b, c]) {
      await parent(client, thing.id, root.id);
      // Make the authored activity distinct rather than relying on creation speed.
      await delay(20);
      await client.tool("update", { id: thing.id, body: `activity on ${thing.title}` });
    }
    const tree = async () =>
      (await client.tool<Items<Tree>>("tree", { ids: [root.id], fields: "id,title,frontier" }))
        .items[0];
    expect((await tree()).children.map((row) => row.id)).toEqual([c.id, b.id, a.id]);
    const nested = await createThing(client, "MCP coverage nested activity");
    await parent(client, nested.id, a.id);
    await delay(20);
    await client.tool("comment", { id: nested.id, body: "newest subtree activity" });
    expect((await tree()).children.map((row) => row.id)).toEqual([a.id, c.id, b.id]);
    expect((await tree()).children[0].children.map((row) => row.id)).toEqual([nested.id]);
    const blocked = await approvedPlan("MCP coverage blocked tree child");
    const blocker = await createThing(client, "MCP coverage tree prerequisite");
    await parent(client, blocked.id, root.id);
    await client.tool("link", { source: blocker.id, target: blocked.id, type: "blocks" });
    const rendered = await tree();
    expect(rendered.frontier).toBe("open");
    expect(rendered.children.find((row) => row.id === blocked.id)?.frontier).toBe("blocked");
  });

  test("apply records the requesting creator and updater while preserving caller metadata", async () => {
    const author = { name: "pi", version: "coverage-batch-author" };
    const editor = { name: "claude-code", version: "coverage-batch-editor" };
    const properties = {
      filed_from: { cwd: "/caller-location" },
      cwd: "/ordinary-metadata",
      scope: ["ordinary-value"],
    };
    const created = await client.tool<Items<Thing>>(
      "apply",
      { fields: "all", ops: [{ op: "new", title: "MCP coverage batch provenance", properties }] },
      author,
    );
    const thing = created.items[0];
    expect(thing).toMatchObject({
      created_by: `${author.name}/${author.version}`,
      updated_by: `${author.name}/${author.version}`,
      properties,
    });
    const updated = await client.tool<Items<Thing>>(
      "apply",
      { fields: "all", ops: [{ op: "update", id: thing.id, body: "edited through apply" }] },
      editor,
    );
    expect(updated.items[0]).toMatchObject({
      id: thing.id,
      created_by: thing.created_by,
      created_at: thing.created_at,
      updated_by: `${editor.name}/${editor.version}`,
      properties,
    });
    expect(await showThing(client, thing.id)).toMatchObject({
      created_by: thing.created_by,
      updated_by: `${editor.name}/${editor.version}`,
      properties,
    });
  });

  test("missing and null mutation ids, legacy selectors and narration on edges are refused", async () => {
    const a = await createThing(client, "MCP coverage mutation validation");
    for (const tool of ["update", "delete"]) {
      const patch = tool === "update" ? { title: "must not land" } : {};
      for (const args of [{ ...patch }, { id: null, ...patch }]) await refuse(client, tool, args);
    }
    const b = await createThing(client, "MCP coverage narration peer");
    const edge = { source: a.id, target: b.id, type: "relates_to" };
    await refuse(client, "link", { ...edge, message: "edges have no narration" });
    expect((await showThing(client, a.id)).edges).toBeUndefined();
    await client.tool("link", edge);
    await refuse(client, "unlink", { ...edge, message: "edges have no narration" });
    expect((await showThing(client, a.id)).edges?.outgoing?.relates_to).toEqual([
      expect.objectContaining({ id: b.id }),
    ]);
    await refuse(client, "show", { ids: [a.id], fields: "outcome" });
    const missing = await missingID();
    const failure = await refuse(client, "show", { ids: [missing] }, "not_found");
    expect(failure).toMatchObject({ input: missing, detail: { kind: "thing" } });
    expect((await showThing(client, a.id)).title).toBe(a.title);
  });
});
