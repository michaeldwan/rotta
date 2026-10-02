import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { createClient, type MCPClient } from "./client.js";
import { startServer, type TestServer } from "./launcher.js";
import {
  close,
  expectFrontier,
  expectIDs,
  expectRefusal,
  link,
  note,
  plan,
  ready,
  show,
  stamp,
  task,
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

async function refuseDone(thing: Thing, code: string) {
  await expectRefusal(
    client,
    "update",
    { id: thing.id, status: "done", message: "Attempted completion" },
    code,
  );
  expect((await show(client, thing.id)).status).toBe("open");
}

describe("close gates by type", () => {
  test("every type requires a message for done and canceled; notes and tasks need no goals", async () => {
    for (const status of ["done", "canceled"] as const) {
      const root = await plan(client, `message root ${status}`, "achieved");
      const step = await task(client, `message task ${status}`, root.id);
      const captured = await note(client, `message note ${status}`);
      for (const thing of [captured, step, root]) {
        await expectRefusal(client, "update", { id: thing.id, status }, "validation");
        expect((await show(client, thing.id)).status).toBe("open");
        const closed = await close(client, thing.id, status);
        expect(closed.status).toBe(status);
        expectFrontier(closed, status);
      }
    }
  });

  test("plans need at least one goal and every goal achieved to close done; cancellation needs neither", async () => {
    const empty = await client.tool<Thing>("new", {
      title: "goalless close",
      type: "plan",
      fields: "all",
    });
    await refuseDone(empty, "unachieved_goals");
    await close(client, empty.id, "canceled");
    const root = await client.tool<Thing>("new", {
      title: "all goal close gate",
      type: "plan",
      fields: "all",
      goals: [
        { outcome: "one", verification: "v1" },
        { outcome: "two", verification: "v2" },
      ],
    });
    await refuseDone(root, "unachieved_goals");
    await client.tool("update", {
      id: root.id,
      goals: root.goals!.map((goal) => ({ id: goal.id, stamp: { verdict: "approved" } })),
    });
    await refuseDone(root, "unachieved_goals");
    await client.tool("update", {
      id: root.id,
      goals: [{ id: root.goals![0].id, stamp: { verdict: "achieved" } }],
    });
    await refuseDone(root, "unachieved_goals");
    await client.tool("update", {
      id: root.id,
      goals: [{ id: root.goals![1].id, stamp: { verdict: "achieved" } }],
    });
    expectFrontier(await show(client, root.id), "reviewable");
    expect((await close(client, root.id)).status).toBe("done");
  });

  test("new refuses a plan created done, with or without goals; a note may be created done, not retyped to a plan", async () => {
    await expectRefusal(
      client,
      "new",
      { title: "goalless done plan", type: "plan", status: "done", message: "finished" },
      "unachieved_goals",
    );
    await expectRefusal(
      client,
      "new",
      {
        title: "done plan with goals",
        status: "done",
        message: "finished",
        goals: [{ outcome: "one", verification: "v1" }],
      },
      "unachieved_goals",
    );
    const captured = await client.tool<Thing>("new", {
      title: "done note",
      status: "done",
      message: "handled",
      fields: "all",
    });
    expect(captured.status).toBe("done");
    // Retyping the done note to a plan would land a goalless done plan.
    await expectRefusal(client, "update", { id: captured.id, type: "plan" }, "unachieved_goals");
    expect(await show(client, captured.id)).toMatchObject({ type: "note", status: "done" });
  });

  test("a note cannot close done over open descendants, unlike a task with only notes", async () => {
    const parent = await note(client, "note parent");
    const child = await note(client, "note child", parent.id);
    expectFrontier(await show(client, parent.id), "open");
    await refuseDone(parent, "open_descendants");
    await close(client, child.id);
    expect((await close(client, parent.id)).status).toBe("done");
  });

  test("an open work descendant blocks a task; notes alone do not, but cannot hide work", async () => {
    const root = await plan(client, "task descendant gate", "approved");
    const parent = await task(client, "task parent", root.id);
    const child = await task(client, "task child", parent.id);
    await refuseDone(parent, "open_descendants");
    await close(client, child.id);
    const bridge = await note(client, "task bridge note", parent.id);
    const work = await plan(client, "work below task note", "approved");
    await link(client, work.id, bridge.id);
    expectFrontier(await show(client, parent.id), "blocked", [
      { thing_id: work.id, type: "open_child" },
    ]);
    await refuseDone(parent, "open_descendants");
    await stamp(client, work, "achieved");
    await close(client, work.id);
    expectFrontier(await show(client, parent.id), "ready");
    await close(client, parent.id);
    expect((await show(client, bridge.id)).status).toBe("open");
    expectIDs((await show(client, bridge.id)).edges!.outgoing!.child_of!, [parent.id]);
    await stamp(client, root, "achieved");
    expectFrontier(await show(client, root.id), "reviewable", [
      { thing_id: bridge.id, type: "open_descendant" },
    ]);
    await refuseDone(root, "open_descendants");
  });

  test("reviewable plans name every open descendant through closed tasks and nested notes", async () => {
    const root = await plan(client, "review agenda", "approved");
    const step = await task(client, "closed implementation", root.id);
    const outer = await note(client, "outer review discovery", step.id);
    const inner = await note(client, "inner review discovery", outer.id);
    const direct = await note(client, "direct review discovery", root.id);
    await close(client, step.id);
    await stamp(client, root, "achieved");
    expectFrontier(await show(client, root.id), "reviewable", [
      { thing_id: outer.id, type: "open_descendant" },
      { thing_id: inner.id, type: "open_descendant" },
      { thing_id: direct.id, type: "open_descendant" },
    ]);
    expectIDs(await ready(client, [root.id]), []);
    await refuseDone(root, "open_descendants");
    await close(client, inner.id);
    await close(client, outer.id);
    await close(client, direct.id, "canceled");
    expectFrontier(await show(client, root.id), "reviewable");
    await close(client, root.id);
    expectFrontier(await show(client, root.id), "done");
  });

  test("nested plan close can move notes to an ancestor for review, retaining the nested note branch", async () => {
    const root = await plan(client, "sweep destination", "approved");
    const nested = await plan(client, "sweep checkpoint", "achieved");
    await link(client, nested.id, root.id);
    const outer = await note(client, "sweep outer", nested.id);
    const inner = await note(client, "sweep inner", outer.id);
    expectFrontier(await show(client, nested.id), "reviewable", [
      { thing_id: outer.id, type: "open_descendant" },
      { thing_id: inner.id, type: "open_descendant" },
    ]);
    await refuseDone(nested, "open_descendants");
    const unrelated = await plan(client, "unrelated sweep destination", "approved");
    for (const destination of [outer.id, unrelated.id]) {
      await expectRefusal(
        client,
        "update",
        {
          id: nested.id,
          status: "done",
          message: "checkpoint complete",
          reparent_notes_to: destination,
        },
        "validation",
      );
      expectIDs((await show(client, outer.id)).edges!.outgoing!.child_of!, [nested.id]);
    }
    const closed = await client.tool<Thing>("update", {
      id: nested.id,
      status: "done",
      message: "checkpoint complete",
      reparent_notes_to: root.id,
      fields: "all",
    });
    expect(closed.status).toBe("done");
    expect(closed.effects).toEqual([
      expect.objectContaining({
        relation: "reparented_note",
        record: expect.objectContaining({
          id: outer.id,
          linked_to: root.id,
          removed_parents: [nested.id],
        }),
      }),
    ]);
    expectIDs((await show(client, outer.id)).edges!.outgoing!.child_of!, [root.id]);
    expectIDs((await show(client, inner.id)).edges!.outgoing!.child_of!, [outer.id]);
    await stamp(client, root, "achieved");
    expectFrontier(await show(client, root.id), "reviewable", [
      { thing_id: outer.id, type: "open_descendant" },
      { thing_id: inner.id, type: "open_descendant" },
    ]);
    await refuseDone(root, "open_descendants");
    for (const [child, parent] of [
      [inner, outer],
      [outer, root],
    ]) {
      await client.tool("apply", {
        ops: [
          { op: "link", source: child.id, target: root.id, type: "relates_to" },
          { op: "unlink", source: child.id, target: parent.id, type: "child_of" },
        ],
      });
    }
    await close(client, root.id);
    for (const child of [outer, inner]) {
      const shown = await show(client, child.id);
      expect(shown.status).toBe("open");
      expectIDs(shown.edges!.outgoing!.relates_to!, [root.id]);
      expect(shown.edges?.outgoing?.child_of ?? []).toEqual([]);
    }
  });
});
