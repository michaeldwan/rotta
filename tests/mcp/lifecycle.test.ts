import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { createClient, type MCPClient } from "./client.js";
import { startServer, type TestServer } from "./launcher.js";
import {
  createThing,
  goal,
  parent,
  refuse,
  showThing,
  type Comment,
  type Items,
  type Thing,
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

describe("thing lifecycle over MCP", () => {
  test("new defaults to an open note, or a plan when goals are supplied", async () => {
    const note = await createThing(client, "MCP lifecycle default note");
    expect(note).toMatchObject({ type: "note", status: "open", frontier: "open", body: "" });
    const plan = await createThing(client, "MCP lifecycle default plan", { goals: [goal] });
    expect(plan).toMatchObject({ type: "plan", status: "open", frontier: "blocked" });
    expect(plan.goals).toEqual([
      expect.objectContaining({ ...goal, state: "declared", position: 1 }),
    ]);
  });

  test("new round-trips note and plan body, subtype, properties and normalized tags", async () => {
    for (const type of ["note", "plan"]) {
      const payload = {
        type,
        body: "MCP lifecycle body\nwith a second line",
        subtype: "custom-reading-aid",
        tags: ["API", "  needs   review  ", "api"],
        properties: {
          area: "lifecycle",
          rank: 3,
          enabled: true,
          nested: { values: [1, "two"] },
          kind: "question",
        },
        ...(type === "plan" ? { goals: [goal] } : {}),
      };
      const created = await createThing(client, `MCP lifecycle explicit ${type}`, payload);
      expect(created).toMatchObject({ ...payload, tags: ["api", "needs-review"] });
      expect(await showThing(client, created.id)).toMatchObject({
        ...payload,
        tags: ["api", "needs-review"],
      });
    }
    expect((await createThing(client, "MCP lifecycle unshaped plan", { type: "plan" })).type).toBe(
      "plan",
    );
  });

  test("new task in a batch has its own authored fields and a qualifying parent", async () => {
    const result = await client.tool<Items<Thing>>("apply", {
      fields: "all",
      ops: [
        { op: "new", ref: "$plan", title: "MCP lifecycle task parent", type: "plan" },
        {
          op: "new",
          ref: "$step",
          title: "MCP lifecycle created task",
          type: "task",
          body: "a step",
          subtype: "chore",
          tags: ["MCP"],
          properties: { area: "lifecycle" },
        },
        { op: "link", source: "$step", target: "$plan", type: "child_of" },
      ],
    });
    const task = await showThing(client, result.items[1].id);
    expect(task).toMatchObject({
      type: "task",
      body: "a step",
      subtype: "chore",
      tags: ["mcp"],
      properties: { area: "lifecycle" },
    });
    expect(task.goals ?? []).toEqual([]);
    expect(task.edges?.outgoing?.child_of?.map((edge) => edge.id)).toEqual([result.items[0].id]);
  });

  test.each([
    ["missing title", {}],
    ["unknown type", { title: "MCP lifecycle invalid", type: "epic" }],
    ["unknown status", { title: "MCP lifecycle invalid", status: "planned" }],
    ["retired status", { title: "MCP lifecycle invalid", status: "submitted" }],
    ["null status", { title: "MCP lifecycle invalid", status: null }],
    ["blank subtype", { title: "MCP lifecycle invalid", subtype: "  " }],
    ["unknown field", { title: "MCP lifecycle invalid", priorty: "high" }],
    ["reserved property", { title: "MCP lifecycle invalid", properties: { tags: ["hidden"] } }],
    [
      "provenance property",
      { title: "MCP lifecycle invalid", properties: { created_by: "spoofed" } },
    ],
    ["file body", { title: "MCP lifecycle invalid", body: { "@file": "/not-read" } }],
    [
      "goal missing verification",
      { title: "MCP lifecycle invalid", goals: [{ outcome: "only one half" }] },
    ],
    [
      "goal blank verification",
      { title: "MCP lifecycle invalid", goals: [{ outcome: "one half", verification: " " }] },
    ],
    [
      "stamp on create",
      { title: "MCP lifecycle invalid", goals: [{ ...goal, stamp: { verdict: "approved" } }] },
    ],
  ])("new refuses %s without creating a row", async (_name, args) => {
    const before = await client.tool("list", { fields: "id" });
    await refuse(client, "new", args);
    expect(await client.tool("list", { fields: "id" })).toEqual(before);
  });

  test("new refuses merge-only goal ids and removal fields", async () => {
    const existing = await createThing(client, "MCP lifecycle existing goal", { goals: [goal] });
    await refuse(client, "new", {
      title: "MCP lifecycle copied goal id",
      goals: [{ ...goal, id: existing.goals![0].id }],
    });
    await refuse(client, "new", {
      title: "MCP lifecycle removal on create",
      goals: [{ ...goal, remove: true }],
    });
  });

  test("new and update use working views by default and honor slim and explicit fields", async () => {
    const created = await client.tool<Thing>("new", {
      title: "MCP lifecycle working view",
      body: "hidden by default",
    });
    expect(created).toMatchObject({
      title: "MCP lifecycle working view",
      status: "open",
      frontier: "open",
      type: "note",
    });
    expect(created).not.toHaveProperty("body");
    expect(created).not.toHaveProperty("created_at");
    expect(
      await client.tool("update", {
        id: created.id,
        title: "MCP lifecycle slim update",
        fields: "slim",
      }),
    ).toEqual({ id: created.id, title: "MCP lifecycle slim update", status: "open" });
    expect(
      await client.tool("update", { id: created.id, body: "now edited", fields: "id,status" }),
    ).toEqual({ id: created.id, status: "open" });
    const defaultUpdate = await client.tool<Thing>("update", {
      id: created.id,
      title: "MCP lifecycle default update",
    });
    expect(defaultUpdate).toMatchObject({
      id: created.id,
      title: "MCP lifecycle default update",
      frontier: "open",
    });
    expect(defaultUpdate).not.toHaveProperty("body");
    expect((await showThing(client, created.id)).body).toBe("now edited");
    const explicit = await client.tool("new", {
      title: "MCP lifecycle projected new",
      fields: "id,title",
    });
    expect(Object.keys(explicit).sort()).toEqual(["id", "title"]);
    await refuse(client, "update", { id: created.id, title: "must not land", fields: "bogus" });
    expect((await showThing(client, created.id)).title).toBe("MCP lifecycle default update");
  });

  test("new refuses a root task and goals on an explicit non-plan", async () => {
    await refuse(
      client,
      "new",
      { title: "MCP lifecycle root task", type: "task" },
      "task_parent_required",
    );
    for (const type of ["note", "task"]) {
      await refuse(
        client,
        "new",
        { title: "MCP lifecycle misplaced goals", type, goals: [goal] },
        "goals_require_plan",
      );
    }
  });

  test("update edits title, body, subtype and tags, preserving omitted fields", async () => {
    const thing = await createThing(client, "MCP lifecycle update original", {
      body: "original body",
      subtype: "question",
      tags: ["old"],
      properties: { area: "keep" },
    });
    const renamed = await client.tool<Thing>("update", {
      id: thing.id,
      title: "MCP lifecycle renamed",
      fields: "all",
    });
    expect(renamed).toMatchObject({
      id: thing.id,
      title: "MCP lifecycle renamed",
      body: "original body",
      subtype: "question",
      tags: ["old"],
    });
    await client.tool("update", {
      id: thing.id,
      body: "replacement body",
      subtype: "spike",
      tags: ["New Tag"],
    });
    expect(await showThing(client, thing.id)).toMatchObject({
      title: renamed.title,
      body: "replacement body",
      subtype: "spike",
      tags: ["new-tag"],
      properties: { area: "keep" },
    });
    await client.tool("update", { id: thing.id, body: "", tags: [] });
    const cleared = await showThing(client, thing.id);
    expect(cleared.body).toBe("");
    expect(cleared.tags ?? []).toEqual([]);
    await refuse(client, "update", { id: thing.id }, "empty_update");
    for (const patch of [
      { status: "planned" },
      { status: "submitted" },
      { subtype: " " },
      { properties: { tags: [] } },
    ]) {
      await refuse(client, "update", { id: thing.id, ...patch });
    }
    expect(await showThing(client, thing.id)).toEqual(cleared);
  });

  test.each(["done", "canceled"])(
    "new and update require a message for %s and retain transition comments",
    async (status) => {
      for (const message of [undefined, "", "  "]) {
        await refuse(client, "new", {
          title: "MCP lifecycle missing close reason",
          status,
          ...(message === undefined ? {} : { message }),
        });
      }
      const created = await createThing(client, `MCP lifecycle created ${status}`, {
        status,
        message: "MCP lifecycle imported disposition",
      });
      expect(created.status).toBe(status);
      expect((await showThing(client, created.id)).comments).toEqual([
        expect.objectContaining({ body: "MCP lifecycle imported disposition", to_status: status }),
      ]);

      const note = await createThing(client, `MCP lifecycle closing ${status}`);
      await refuse(client, "update", { id: note.id, status });
      await refuse(client, "update", { id: note.id, status, message: " " });
      expect((await showThing(client, note.id)).status).toBe("open");
      await client.tool("update", {
        id: note.id,
        status,
        message: "MCP lifecycle closed with reason",
      });
      expect((await showThing(client, note.id)).comments).toEqual([
        expect.objectContaining({
          body: "MCP lifecycle closed with reason",
          from_status: "open",
          to_status: status,
        }),
      ]);
      await client.tool("update", { id: note.id, title: "MCP lifecycle terminal rename" });
      expect((await showThing(client, note.id)).status).toBe(status);
      await client.tool("update", { id: note.id, status: "open" });
      expect((await showThing(client, note.id)).status).toBe("open");
    },
  );

  test("a message on a nonterminal create does not create a transition comment", async () => {
    const note = await createThing(client, "MCP lifecycle nonterminal message", {
      message: "not a transition",
    });
    expect((await showThing(client, note.id)).comments ?? []).toEqual([]);
  });

  test("comment has one home, captures title and body, and is not a thing or edge", async () => {
    const note = await createThing(client, "MCP lifecycle comment home", {
      properties: { lifecycleCommentHome: true },
    });
    const comment = await client.tool<Comment>("comment", {
      id: note.id,
      title: "decision",
      body: "MCP lifecycle comment prose",
      fields: "all",
    });
    expect(comment).toMatchObject({
      thing_id: note.id,
      title: "decision",
      body: "MCP lifecycle comment prose",
    });
    expect(comment).not.toHaveProperty("type");
    expect(comment).not.toHaveProperty("status");
    const shown = await showThing(client, note.id);
    expect(shown.comments).toEqual([
      expect.objectContaining({ id: comment.id, body: comment.body }),
    ]);
    expect(shown.edges?.outgoing?.relates_to ?? []).toEqual([]);
    const titleOnly = await client.tool<Comment>("comment", {
      id: note.id,
      title: "title-only decision",
      body: "",
    });
    expect(titleOnly.body).toBe("");
    for (const args of [
      {},
      { body: " " },
      { body: "x", status: "open" },
      { body: "x", subtype: "bug" },
    ]) {
      await refuse(client, "comment", { id: note.id, ...args });
    }
    await refuse(client, "comment", { body: "homeless" });
    const listed = await client.tool<Items<Thing>>("list", {
      filter: { properties: { lifecycleCommentHome: true } },
    });
    expect(listed.items).toEqual([expect.objectContaining({ id: note.id, type: "note" })]);
    expect((await showThing(client, note.id)).comments).toHaveLength(2);
  });

  test("delete returns a projected snapshot, removes its owned descendants, and preserves shared children", async () => {
    const root = await createThing(client, "MCP lifecycle deleted root", {
      properties: { area: "delete" },
    });
    const child = await createThing(client, "MCP lifecycle deleted child");
    const outside = await createThing(client, "MCP lifecycle surviving root");
    const shared = await createThing(client, "MCP lifecycle shared child");
    await parent(client, child.id, root.id);
    await parent(client, shared.id, root.id);
    await parent(client, shared.id, outside.id);
    await client.tool("comment", { id: root.id, body: "deleted context" });
    await refuse(client, "delete", { id: root.id, fields: "not_a_field" });
    expect((await showThing(client, root.id)).title).toBe(root.title);
    const deleted = await client.tool<Thing>("delete", {
      id: root.id,
      fields: "id,title,properties.area,effects",
    });
    expect(deleted).toMatchObject({
      id: root.id,
      title: root.title,
      properties: { area: "delete" },
    });
    expect(deleted).not.toHaveProperty("body");
    expect(deleted.effects).toEqual(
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
    for (const id of [root.id, child.id]) {
      await refuse(client, "show", { ids: [id] }, "not_found");
      await refuse(client, "update", { id, title: "cannot resurrect" }, "not_found");
    }
    await refuse(client, "delete", { id: root.id }, "not_found");
    await refuse(client, "comment", { id: root.id, body: "cannot comment" }, "not_found");
    expect((await showThing(client, shared.id)).status).toBe("open");
    const rows = await client.tool<Items<Thing>>("list", {
      filter: { status: ["open", "done", "canceled"] },
    });
    expect(rows.items.map((row) => row.id)).not.toContain(root.id);
    expect(rows.items.map((row) => row.id)).not.toContain(child.id);
  });

  test("delete snapshot retains derived frontier from goals and blockers", async () => {
    const unapproved = await createThing(client, "MCP lifecycle goal-blocked delete", {
      goals: [goal],
    });
    expect((await client.tool<Thing>("delete", { id: unapproved.id })).frontier).toBe("blocked");
    const blocked = await createThing(client, "MCP lifecycle edge-blocked delete", {
      goals: [goal],
    });
    await client.tool("update", {
      id: blocked.id,
      goals: [{ id: blocked.goals![0].id, stamp: { verdict: "approved" } }],
    });
    const blocker = await createThing(client, "MCP lifecycle delete blocker");
    await client.tool("link", { source: blocker.id, target: blocked.id, type: "blocks" });
    const deleted = await client.tool<Thing>("delete", { id: blocked.id });
    expect(deleted.frontier).toBe("blocked");
    expect(deleted).not.toHaveProperty("edges");
  });

  test("provenance records each calling clientInfo, preserving the creator on another agent update", async () => {
    const a = { name: "claude-code", version: "lifecycle-author" };
    const b = { name: "pi", version: "lifecycle-editor" };
    const created = await client.tool<Thing>(
      "new",
      {
        title: "MCP lifecycle provenance",
        body: "original",
        fields: "all",
        properties: { filed_from: { cwd: "/caller-supplied" } },
      },
      a,
    );
    expect(created).toMatchObject({
      created_by: `${a.name}/${a.version}`,
      updated_by: `${a.name}/${a.version}`,
      properties: { filed_from: { cwd: "/caller-supplied" } },
    });
    const updated = await client.tool<Thing>(
      "update",
      { id: created.id, body: "edited", fields: "all" },
      b,
    );
    expect(updated).toMatchObject({
      created_by: created.created_by,
      created_at: created.created_at,
      updated_by: `${b.name}/${b.version}`,
      body: "edited",
    });
    expect(await showThing(client, created.id)).toMatchObject({
      created_by: created.created_by,
      updated_by: updated.updated_by,
    });
    const comment = await client.tool<Comment>(
      "comment",
      { id: created.id, body: "MCP lifecycle second agent context" },
      b,
    );
    expect(comment.created_by).toBe(`${b.name}/${b.version}`);
    await refuse(client, "new", { title: "MCP lifecycle spoofed author", created_by: "forged" });
    await refuse(client, "update", { id: created.id, updated_by: "forged" });
  });
});
