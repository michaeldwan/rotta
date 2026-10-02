import { afterAll, beforeAll, describe, test } from "vitest";
import { createClient, type MCPClient } from "./client.js";
import { startServer, type TestServer } from "./launcher.js";
import {
  close,
  expectFrontier,
  expectIDs,
  link,
  note,
  plan,
  ready,
  show,
  stamp,
  task,
  type Items,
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

describe("frontier values and reasons", () => {
  test("all six values read back through show and list; notes stay open even with blockers", async () => {
    const actionable = await plan(client, "ready plan", "approved");
    const blocked = await client.tool<Thing>("new", {
      title: "unshaped plan",
      type: "plan",
      fields: "all",
    });
    const review = await plan(client, "review plan", "achieved");
    const captured = await note(client, "captured note");
    await link(client, actionable.id, captured.id, "blocks");
    const done = await close(client, (await note(client, "finished note")).id);
    const canceled = await close(client, (await note(client, "dismissed note")).id, "canceled");
    const cases = [
      [actionable, "ready", []],
      [blocked, "blocked", [{ thing_id: blocked.id, type: "no_goals" }]],
      [review, "reviewable", []],
      [captured, "open", []],
      [done, "done", []],
      [canceled, "canceled", []],
    ] as const;
    const listed = await client.tool<Items<Thing>>("list", {
      filter: { status: ["open", "done", "canceled"] },
      fields: "all",
    });
    for (const [thing, frontier, reasons] of cases) {
      expectFrontier(await show(client, thing.id), frontier, [...reasons]);
      expectFrontier(
        listed.items.find((row) => row.id === thing.id)!,
        frontier,
        [...reasons],
      );
    }
    expectIDs(await ready(client, [captured.id]), [actionable.id]);
    expectIDs(await ready(client, [(await note(client, "unblocked observation")).id]), []);
  });

  test("open_blocker names the unfinished predecessor; either terminal status removes it", async () => {
    for (const terminal of ["done", "canceled"] as const) {
      const target = await plan(client, `blocked until ${terminal}`, "approved");
      const blocker = await note(client, `blocker ${terminal}`);
      await link(client, blocker.id, target.id, "blocks");
      expectFrontier(await show(client, target.id), "blocked", [
        { thing_id: blocker.id, type: "open_blocker" },
      ]);
      expectIDs(await ready(client, [target.id]), []);
      await close(client, blocker.id, terminal);
      expectFrontier(await show(client, target.id), "ready");
      expectIDs(await ready(client, [target.id]), [target.id]);
    }
  });

  test("ancestor_blocker names the blocker, not the ancestor, two child_of hops away", async () => {
    const root = await plan(client, "blocked ancestor", "approved");
    const middle = await task(client, "middle task", root.id);
    const leaf = await task(client, "leaf task", middle.id);
    const blocker = await plan(client, "ancestor prerequisite", "approved");
    await link(client, blocker.id, root.id, "blocks");
    expectFrontier(await show(client, leaf.id), "blocked", [
      { thing_id: blocker.id, type: "ancestor_blocker" },
    ]);
    expectIDs(await ready(client, [root.id]), [blocker.id]);
    await stamp(client, blocker, "achieved");
    await close(client, blocker.id);
    expectFrontier(await show(client, leaf.id), "ready");
    expectIDs(await ready(client, [root.id]), [leaf.id]);
  });

  test("ancestor_unapproved names a declared or goalless ancestor plan, not the task parent", async () => {
    for (const hasGoals of [true, false]) {
      let root = hasGoals
        ? await plan(client, "declared ancestor")
        : await client.tool<Thing>("new", {
            title: "goalless ancestor",
            type: "plan",
            fields: "all",
          });
      const middle = await task(client, "unapproved middle", root.id);
      const leaf = await task(client, "unapproved leaf", middle.id);
      expectFrontier(await show(client, leaf.id), "blocked", [
        { thing_id: root.id, type: "ancestor_unapproved" },
      ]);
      expectIDs(await ready(client, [root.id]), []);
      if (!hasGoals)
        root = await client.tool<Thing>("update", {
          id: root.id,
          goals: [{ outcome: "scoped", verification: "scope checked" }],
          fields: "all",
        });
      await stamp(client, root, "approved");
      expectFrontier(await show(client, leaf.id), "ready");
      expectIDs(await ready(client, [root.id]), [leaf.id]);
    }
  });

  test("open_child and unplanned_child distinguish tasks, plans with goals, and goalless plans", async () => {
    const root = await plan(client, "child reason root", "approved");
    const step = await task(client, "work step", root.id);
    const declared = await plan(client, "declared child plan");
    const unplanned = await client.tool<Thing>("new", {
      title: "unplanned child plan",
      type: "plan",
      fields: "all",
    });
    await link(client, declared.id, root.id);
    await link(client, unplanned.id, root.id);
    expectFrontier(await show(client, root.id), "blocked", [
      { thing_id: step.id, type: "open_child" },
      { thing_id: declared.id, type: "open_child" },
      { thing_id: unplanned.id, type: "unplanned_child" },
    ]);
    await close(client, step.id);
    await close(client, declared.id, "canceled");
    await close(client, unplanned.id, "canceled");
    expectFrontier(await show(client, root.id), "ready");
  });

  test("goal_unapproved names the goal; no_goals names the plan itself", async () => {
    const root = await plan(client, "unapproved own goal");
    expectFrontier(root, "blocked", [{ thing_id: root.goals![0].id, type: "goal_unapproved" }]);
    await stamp(client, root, "approved");
    expectFrontier(await show(client, root.id), "ready");
    await client.tool("update", { id: root.id, goals: [{ id: root.goals![0].id, remove: true }] });
    expectFrontier(await show(client, root.id), "blocked", [
      { thing_id: root.id, type: "no_goals" },
    ]);
  });

  test("notes are transparent until the first task or plan; achieving the root does not hide that work", async () => {
    const root = await plan(client, "note bridge root", "approved");
    const outer = await note(client, "bridge outer", root.id);
    const inner = await note(client, "bridge inner", outer.id);
    const nested = await plan(client, "work behind notes", "approved");
    await link(client, nested.id, inner.id);
    const leaf = await task(client, "work behind plan", nested.id);
    for (const verdict of ["approved", "achieved"] as const) {
      await stamp(client, root, verdict);
      expectFrontier(await show(client, root.id), "blocked", [
        { thing_id: nested.id, type: "open_child" },
      ]);
      expectIDs(await ready(client, [root.id]), [leaf.id]);
    }
    await close(client, leaf.id);
    await stamp(client, nested, "achieved");
    await close(client, nested.id);
    expectFrontier(await show(client, root.id), "reviewable", [
      { thing_id: outer.id, type: "open_descendant" },
      { thing_id: inner.id, type: "open_descendant" },
    ]);
  });
});
