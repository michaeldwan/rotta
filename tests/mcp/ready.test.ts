import { afterAll, beforeAll, describe, expect, test } from "vitest";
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
  type ID,
  type Items,
} from "./frontier-fixtures.js";

let server: TestServer;
let client: MCPClient;
beforeAll(async () => {
  server = await startServer();
  client = createClient(server.url, server.project);
  expect(await ready(client)).toEqual([]);
});
afterAll(async () => {
  await server?.stop();
});

describe("ready membership", () => {
  test("returns leaves, not collapsed roots, descends through terminal parents, and returns a target when its work lands", async () => {
    const root = await plan(client, "roots plan", "approved");
    const middle = await task(client, "roots middle", root.id);
    const a = await task(client, "roots a", middle.id);
    const b = await task(client, "roots b", middle.id);
    const terminal = await note(client, "terminal parent", root.id);
    await close(client, terminal.id);
    const grandchild = await plan(client, "live under terminal parent", "approved");
    await link(client, grandchild.id, terminal.id);
    const captured = await note(client, "root observation", root.id);
    await client.tool("add_comment", { id: root.id, body: "A comment is not work" });
    const ids = [root.id, middle.id, a.id, b.id, terminal.id, grandchild.id, captured.id];
    expectIDs(
      (await ready(client)).filter((row) => ids.includes(row.id)),
      [a.id, b.id, grandchild.id],
    );
    expectIDs(await ready(client, [root.id]), [a.id, b.id, grandchild.id]);
    await close(client, a.id);
    await close(client, b.id);
    await close(client, middle.id);
    await stamp(client, grandchild, "achieved");
    await close(client, grandchild.id);
    expectIDs(await ready(client, [root.id]), [root.id]);
    expectIDs(
      (await ready(client)).filter((row) => ids.includes(row.id)),
      [root.id],
    );
    await stamp(client, root, "achieved");
    expectIDs(await ready(client, [root.id]), []);
  });

  test("targets include transitive unfinished blockers and their decomposition, expanding alternating edge types", async () => {
    const target = await plan(client, "closure target", "approved");
    const a = await plan(client, "closure blocker a", "approved");
    const b = await plan(client, "closure blocker b", "approved");
    const child = await task(client, "closure blocker child", b.id);
    const c = await plan(client, "closure child prerequisite", "approved");
    const unrelated = await plan(client, "unrelated ready plan", "approved");
    await link(client, a.id, target.id, "blocks");
    await link(client, b.id, a.id, "blocks");
    await link(client, c.id, child.id, "blocks");
    await link(client, unrelated.id, target.id, "relates_to");
    expectIDs(await ready(client, [target.id]), [c.id]);
    await stamp(client, c, "achieved");
    await close(client, c.id);
    expectIDs(await ready(client, [target.id]), [child.id]);
    await close(client, child.id);
    expectIDs(await ready(client, [target.id]), [b.id]);
  });

  test("multiple targets union their closures, deduplicate shared blockers, and count unblocks", async () => {
    const one = await plan(client, "union target one", "approved");
    const two = await plan(client, "union target two", "approved");
    const shared = await plan(client, "union shared prerequisite", "approved");
    const onlyOne = await plan(client, "union first prerequisite", "approved");
    await link(client, shared.id, one.id, "blocks");
    await link(client, shared.id, two.id, "blocks");
    await link(client, onlyOne.id, one.id, "blocks");
    const rows = await ready(client, [one.id, two.id]);
    expectIDs(rows, [shared.id, onlyOne.id]);
    expect(rows.find((row) => row.id === shared.id)?.unblocks).toBe(2);
    expect(rows.find((row) => row.id === onlyOne.id)?.unblocks).toBe(1);
    await close(client, one.id, "canceled");
    expect((await ready(client, [two.id])).find((row) => row.id === shared.id)?.unblocks).toBe(1);
  });

  test("targeted blockers stop at terminal nodes while global ready follows transitive blockers", async () => {
    for (const status of ["done", "canceled"] as const) {
      const target = await plan(client, `terminal chain target ${status}`, "approved");
      const terminal = await plan(client, `terminal chain middle ${status}`, "achieved");
      await close(client, terminal.id, status);
      const upstream = await plan(client, `terminal chain upstream ${status}`, "approved");
      await link(client, terminal.id, target.id, "blocks");
      await link(client, upstream.id, terminal.id, "blocks");
      expectFrontier(await show(client, target.id), "ready");
      expectIDs(await ready(client, [target.id]), [target.id]);
      const ids = [target.id, terminal.id, upstream.id];
      expectIDs(
        (await ready(client)).filter((row) => ids.includes(row.id)),
        [upstream.id],
      );
    }
  });

  test("claims change only the claim filter; blocked and reviewable claims stay out", async () => {
    const root = await plan(client, "claimed root", "approved");
    const claimed = await task(client, "claimed ready work", root.id);
    const unclaimed = await task(client, "unclaimed ready work", root.id);
    const blocked = await plan(client, "claimed declared work");
    const review = await plan(client, "claimed review work", "achieved");
    await link(client, blocked.id, root.id);
    await link(client, review.id, root.id);
    const claims = await client.tool<Items<{ thing_id: ID; token: string }>>("claim", {
      ids: [claimed.id, blocked.id, review.id],
    });
    expectIDs(
      claims.items.map((row) => ({ id: row.thing_id })),
      [claimed.id, blocked.id, review.id],
    );
    expectFrontier(await show(client, claimed.id), "ready");
    expectIDs(await ready(client, [root.id]), [unclaimed.id]);
    const included = await ready(client, [root.id], true);
    expectIDs(included, [claimed.id, unclaimed.id]);
    const claim = {
      claimed_by: expect.any(String),
      claimed_at: expect.stringMatching(/^\d{4}-/),
      expires_at: expect.stringMatching(/^\d{4}-/),
    };
    expect(included.find((row) => row.id === claimed.id)).toMatchObject({ claimed: true, claim });
    expect(included.find((row) => row.id === unclaimed.id)?.claim).toBeUndefined();
    const projection = await client.tool<Items<{ id: ID; claimed: boolean; claim?: unknown }>>(
      "ready",
      {
        targets: [root.id],
        include_claimed: true,
        fields: ["id", "claimed", "claim"],
      },
    );
    expectIDs(projection.items, [claimed.id, unclaimed.id]);
    expect(projection.items.find((row) => row.id === claimed.id)).toMatchObject({
      claimed: true,
      claim,
    });
    await client.tool("release", { ids: [claimed.id], token: claims.items[0].token });
    expectIDs(await ready(client, [root.id]), [claimed.id, unclaimed.id]);
  });
});
