import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { createClient, type MCPClient } from "./client.js";
import { agentActor, startServer, type TestServer } from "./launcher.js";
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
      ops: [
        { op: "create", ref: "$plan", title: "MCP lifecycle task parent", type: "plan" },
        {
          op: "create",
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
    ["any status", { title: "MCP lifecycle invalid", status: "open" }],
    ["a closing message", { title: "MCP lifecycle invalid", message: "closed on create" }],
    ["a string parent", { title: "MCP lifecycle invalid", parent: "1" }],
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
  ])("create refuses %s without creating a row", async (_name, args) => {
    const before = await client.tool("list", { fields: ["id"] });
    await refuse(client, "create", args);
    expect(await client.tool("list", { fields: ["id"] })).toEqual(before);
  });

  test("create refuses goal ids and removal fields", async () => {
    const existing = await createThing(client, "MCP lifecycle existing goal", { goals: [goal] });
    await refuse(client, "create", {
      title: "MCP lifecycle copied goal id",
      goals: [{ ...goal, id: existing.goals![0].id }],
    });
    await refuse(client, "create", {
      title: "MCP lifecycle removal on create",
      goals: [{ ...goal, remove: true }],
    });
  });

  test("create and update return the working view and take no fields", async () => {
    const created = await client.tool<Thing>("create", {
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
    const defaultUpdate = await client.tool<Thing>("update", {
      id: created.id,
      title: "MCP lifecycle default update",
      body: "now edited",
    });
    expect(defaultUpdate).toMatchObject({
      id: created.id,
      title: "MCP lifecycle default update",
      frontier: "open",
    });
    expect(defaultUpdate).not.toHaveProperty("body");
    expect((await showThing(client, created.id)).body).toBe("now edited");
    await refuse(client, "create", { title: "MCP lifecycle projected new", fields: ["id"] });
    await refuse(client, "update", { id: created.id, title: "must not land", fields: ["id"] });
    expect((await showThing(client, created.id)).title).toBe("MCP lifecycle default update");
  });

  test("create refuses a root task and goals on an explicit non-plan", async () => {
    await refuse(
      client,
      "create",
      { title: "MCP lifecycle root task", type: "task" },
      "task_parent_required",
    );
    for (const type of ["note", "task"]) {
      await refuse(
        client,
        "create",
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
    const renamed = await client.write<Thing>("update", {
      id: thing.id,
      title: "MCP lifecycle renamed",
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
      { status: "done", message: "update closes nothing" },
      { goals: [goal] },
      { comments: [] },
      { reparent_to: null },
      { subtype: " " },
      { properties: { tags: [] } },
    ]) {
      await refuse(client, "update", { id: thing.id, ...patch });
    }
    expect(await showThing(client, thing.id)).toEqual(cleared);
  });

  test.each(["done", "canceled"])(
    "close requires a message for %s and retains the transition comment; reopen undoes it",
    async (status) => {
      const note = await createThing(client, `MCP lifecycle closing ${status}`);
      for (const message of [undefined, "", "  "]) {
        await refuse(client, "close", {
          id: note.id,
          status,
          ...(message === undefined ? {} : { message }),
        });
      }
      expect((await showThing(client, note.id)).status).toBe("open");
      await client.tool("close", {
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
      await client.tool("reopen", { id: note.id });
      expect((await showThing(client, note.id)).status).toBe("open");
    },
  );

  test("create with parent files the child_of edge with the thing", async () => {
    const plan = await createThing(client, "MCP lifecycle filed under", { type: "plan" });
    const step = await createThing(client, "MCP lifecycle filed task", {
      type: "task",
      parent: plan.id,
    });
    expect(step.edges?.outgoing?.child_of?.map((edge) => edge.id)).toEqual([plan.id]);
    await refuse(client, "create", { title: "MCP lifecycle lost", parent: 999_999 }, "not_found");
  });

  test("comment has one home, captures title and body, and is not a thing or edge", async () => {
    const note = await createThing(client, "MCP lifecycle comment home", {
      properties: { lifecycleCommentHome: true },
    });
    const comment = await client.tool<Comment>("add_comment", {
      id: note.id,
      title: "decision",
      body: "MCP lifecycle comment prose",
    });
    expect(comment).toMatchObject({
      thing_id: note.id,
      body: "MCP lifecycle comment prose",
    });
    expect(comment).not.toHaveProperty("type");
    expect(comment).not.toHaveProperty("status");
    const shown = await showThing(client, note.id);
    expect(shown.comments).toEqual([
      expect.objectContaining({ id: comment.id, body: comment.body }),
    ]);
    expect(shown.edges?.outgoing?.relates_to ?? []).toEqual([]);
    const titleOnly = await client.tool<Comment>("add_comment", {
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
      await refuse(client, "add_comment", { id: note.id, ...args });
    }
    await refuse(client, "add_comment", { body: "homeless" });
    const listed = await client.tool<Items<Thing>>("list", {
      filter: { properties: { lifecycleCommentHome: [true] } },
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
    await client.tool("add_comment", { id: root.id, body: "deleted context" });
    await refuse(client, "delete", { id: root.id, fields: ["id"] });
    expect((await showThing(client, root.id)).title).toBe(root.title);
    const deleted = await client.tool<Thing>("delete", {
      id: root.id,
    });
    expect(deleted).toMatchObject({ id: root.id, title: root.title, status: "open" });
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
    await refuse(client, "add_comment", { id: root.id, body: "cannot comment" }, "not_found");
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
    await client.tool("approve_goals", { id: blocked.id });
    const blocker = await createThing(client, "MCP lifecycle delete blocker");
    await client.tool("link", { source: blocker.id, target: blocked.id, type: "blocks" });
    const deleted = await client.tool<Thing>("delete", { id: blocked.id });
    expect(deleted.frontier).toBe("blocked");
    expect(deleted).not.toHaveProperty("edges");
  });

  test("provenance records each calling client as its agent, preserving the creator on another agent's update", async () => {
    const a = { name: "claude-code", version: "lifecycle-author" };
    const b = { name: "pi", version: "lifecycle-editor" };
    const created = await client.write<Thing>(
      "create",
      {
        title: "MCP lifecycle provenance",
        body: "original",
        properties: { filed_from: { cwd: "/caller-supplied" } },
      },
      a,
    );
    expect(created).toMatchObject({
      created_by: agentActor(a.name),
      updated_by: agentActor(a.name),
      properties: { filed_from: { cwd: "/caller-supplied" } },
    });
    const updated = await client.write<Thing>("update", { id: created.id, body: "edited" }, b);
    expect(updated).toMatchObject({
      created_by: created.created_by,
      created_at: created.created_at,
      updated_by: agentActor(b.name),
      body: "edited",
    });
    expect(await showThing(client, created.id)).toMatchObject({
      created_by: created.created_by,
      updated_by: updated.updated_by,
    });
    const comment = await client.tool<Comment>(
      "add_comment",
      { id: created.id, body: "MCP lifecycle second agent context" },
      b,
    );
    expect(comment.created_by).toEqual(agentActor(b.name));
    await refuse(client, "create", { title: "MCP lifecycle spoofed author", created_by: "forged" });
    await refuse(client, "update", { id: created.id, updated_by: "forged" });
  });
});
