import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import {
  createClient,
  readyFields,
  thingFields,
  type Actor,
  type ClientInfo,
  type MCPClient,
} from "./client.js";
import { hosted } from "./hosted.js";
import { agentActor, startServer, type TestServer } from "./launcher.js";

type ID = string | number;
interface Thing {
  id: ID;
  status: string;
  frontier: string;
  claimed?: boolean;
  claim?: { claimed_by?: Actor; claimed_at: string; expires_at: string; yours?: boolean };
  updated_at: string;
  updated_by: Actor;
  goals: { id: ID }[];
  token?: unknown;
}
interface Claim {
  thing_id: ID;
  token: string;
  claimed_by: Actor;
  claimed_at: string;
  expires_at: string;
}
const agentA = { name: "claude-code", version: "claims-a" };
const agentB = { name: "pi", version: "claims-b" };

let server: TestServer;
let client: MCPClient;
beforeAll(async () => {
  server = await startServer();
  client = createClient(server.url, server.project);
});
afterAll(async () => {
  await server?.stop();
});

async function readyPlan(title: string): Promise<Thing> {
  const plan = await client.write<Thing>(
    "create",
    {
      title,
      type: "plan",
      goals: [{ outcome: "work complete", verification: "check work" }],
    },
    agentA,
  );
  expect(plan.goals).toHaveLength(1);
  return client.write<Thing>("approve_goals", { id: plan.id }, agentA);
}
async function claim(ids: ID[], token?: string, agent: ClientInfo = agentA): Promise<Claim[]> {
  const { items } = await client.tool<{ items: Claim[] }>(
    "claim",
    { ids, ...(token === undefined ? {} : { token }) },
    agent,
  );
  expect(items.map((item) => item.thing_id)).toEqual(ids);
  for (const item of items) {
    expect(typeof item.token).toBe("string");
    expect(item.token.length).toBeGreaterThan(0);
    expect(item.claimed_by).toEqual(agentActor(agent.name));
    expect(item.claimed_at.length).toBeGreaterThan(0);
  }
  return items;
}
async function show(id: ID): Promise<Thing> {
  const { items } = await client.tool<{ items: Thing[] }>("show", { ids: [id] });
  expect(items).toHaveLength(1);
  return items[0];
}
async function ready(id: ID, include_claimed = false): Promise<Thing[]> {
  return (
    await client.tool<{ items: Thing[] }>("ready", {
      targets: [id],
      include_claimed,
      fields: readyFields,
    })
  ).items;
}
async function release(ids: ID[], token?: string, agent: ClientInfo = agentA) {
  const { items } = await client.tool<{ items: { thing_id: ID }[] }>(
    "release",
    {
      ids,
      ...(token === undefined ? {} : { token }),
    },
    agent,
  );
  expect(items).toEqual(ids.map((thing_id) => ({ thing_id })));
}
async function refuses(
  tool: string,
  args: Record<string, unknown>,
  code: string,
  agent: ClientInfo = agentB,
) {
  const result = await client.callTool(tool, args, agent);
  expect(result.isError).toBe(true);
  expect(result.refusal).toMatchObject({ code });
  return result;
}

describe("claims held by server-issued tokens", () => {
  test("claim hides ready work, re-claim accepts its token, and release restores readiness without editing the thing", async () => {
    const plan = await readyPlan("ready claimed plan");
    expect(plan.frontier).toBe("ready");
    expect((await ready(plan.id)).map((thing) => thing.id)).toContain(plan.id);
    const [held] = await claim([plan.id]);
    const shown = await show(plan.id);
    expect(shown).toMatchObject({
      claimed: true,
      frontier: "ready",
      updated_at: plan.updated_at,
      updated_by: plan.updated_by,
    });
    expect(shown.token).toBeUndefined();
    const listed = await client.tool<{ items: Thing[] }>("list", { fields: thingFields });
    expect(listed.items.find((thing) => thing.id === plan.id)).toMatchObject({ claimed: true });
    expect(JSON.stringify(listed)).not.toContain(held.token);
    expect(await ready(plan.id)).toEqual([]);
    const included = await ready(plan.id, true);
    expect(included).toEqual([
      expect.objectContaining({
        id: plan.id,
        claimed: true,
        frontier: "ready",
        claim: {
          claimed_by: held.claimed_by,
          claimed_at: held.claimed_at,
          expires_at: held.expires_at,
        },
      }),
    ]);
    expect(included[0].token).toBeUndefined();

    const refused = await refuses("claim", { ids: [plan.id] }, "claim_held");
    expect(refused.refusal).toMatchObject({
      thing_id: plan.id,
      claimed_by: agentActor(agentA.name),
    });
    // Identity alone doesn't prove ownership, even for the same agent.
    await refuses("claim", { ids: [plan.id] }, "claim_held", agentA);
    const [again] = await claim([plan.id], held.token);
    expect(again.token).toBe(held.token);
    await release([plan.id], held.token);
    expect((await ready(plan.id)).map((thing) => thing.id)).toContain(plan.id);
    const released = await show(plan.id);
    expect(released.claimed ?? false).toBe(false);
    expect(released).toMatchObject({
      frontier: "ready",
      updated_at: plan.updated_at,
      updated_by: plan.updated_by,
    });
    await release([plan.id], held.token);
    await release([plan.id]);
  });

  test("one batch shares a token, later claims can reuse it, and another agent can present it", async () => {
    const a = await readyPlan("multi claim a");
    const b = await readyPlan("multi claim b");
    const c = await readyPlan("multi claim c");
    const claims = await claim([a.id, b.id]);
    expect(claims[1].token).toBe(claims[0].token);
    const [later] = await claim([c.id], claims[0].token);
    expect(later.token).toBe(claims[0].token);
    const [transferred] = await claim([a.id], claims[0].token, agentB);
    expect(transferred.token).toBe(claims[0].token);
    await release([a.id, b.id, c.id], claims[0].token, agentB);
    for (const id of [a.id, b.id, c.id]) expect((await show(id)).claimed ?? false).toBe(false);
  });

  test("release by token releases only the named ids, preserving other claims held by that token", async () => {
    const a = await readyPlan("partial token release a");
    const b = await readyPlan("partial token release b");
    const claims = await claim([a.id, b.id]);
    expect(claims[1].token).toBe(claims[0].token);

    await release([a.id], claims[0].token);
    expect((await show(a.id)).claimed ?? false).toBe(false);
    expect((await ready(a.id)).map((thing) => thing.id)).toContain(a.id);
    expect((await show(b.id)).claimed).toBe(true);
    expect(await ready(b.id)).toEqual([]);
    await refuses("claim", { ids: [b.id] }, "claim_held", agentB);

    await release([b.id], claims[0].token);
    expect((await ready(b.id)).map((thing) => thing.id)).toContain(b.id);
  });

  test("a release with another or stale token cannot drop a claim, but tokenless release can", async () => {
    const a = await readyPlan("token owner a");
    const b = await readyPlan("token owner b");
    const [heldA] = await claim([a.id]);
    const [heldB] = await claim([b.id], undefined, agentB);
    await refuses("claim", { ids: [a.id], token: heldB.token }, "claim_held");
    await refuses("release", { ids: [a.id], token: heldB.token }, "claim_held");
    expect((await show(a.id)).claimed).toBe(true);
    expect(await ready(a.id)).toEqual([]);
    await release([a.id], undefined, agentB);
    const [replacement] = await claim([a.id], heldB.token, agentB);
    await refuses("release", { ids: [a.id], token: heldA.token }, "claim_held", agentA);
    expect((await show(a.id)).claimed).toBe(true);
    await release([a.id, b.id], replacement.token);
    expect((await ready(a.id)).map((thing) => thing.id)).toContain(a.id);
  });

  test("multi-id claim and release keep successful ids when another id is refused", async () => {
    const held = await readyPlan("partial held");
    const free = await readyPlan("partial free");
    const [owner] = await claim([held.id]);
    const partialClaim = await client.tool<{
      items: Claim[];
      errors: Array<{ id: ID; code: string }>;
    }>("claim", { ids: [held.id, free.id] }, agentB);
    expect(partialClaim.items.map((item) => item.thing_id)).toEqual([free.id]);
    expect(partialClaim.errors).toEqual([
      expect.objectContaining({ id: held.id, code: "claim_held" }),
    ]);
    expect((await show(held.id)).claimed).toBe(true);
    expect((await show(free.id)).claimed).toBe(true);
    await release([free.id]);
    const [other] = await claim([free.id], undefined, agentB);
    const partialRelease = await client.tool<{
      items: Array<{ thing_id: ID }>;
      errors: Array<{ id: ID; code: string }>;
    }>("release", { ids: [held.id, free.id], token: other.token }, agentB);
    expect(partialRelease.items).toEqual([{ thing_id: free.id }]);
    expect(partialRelease.errors).toEqual([
      expect.objectContaining({ id: held.id, code: "claim_held" }),
    ]);
    expect((await show(held.id)).claimed).toBe(true);
    expect((await show(free.id)).claimed ?? false).toBe(false);
    await release([held.id], owner.token);
  });

  test("competing agents have only one successful claim", async () => {
    const plan = await readyPlan("concurrent claim");
    const results = await Promise.all(
      [agentA, agentB].map((agent) =>
        client.callTool<{ items: Claim[] }>("claim", { ids: [plan.id] }, agent),
      ),
    );
    const winners = results.filter((result) => !result.isError);
    const losers = results.filter((result) => result.isError);
    expect(winners).toHaveLength(1);
    expect(losers).toHaveLength(1);
    expect(losers[0].refusal).toMatchObject({ code: "claim_held" });
    expect(winners[0].data?.items).toHaveLength(1);
    await release([plan.id], winners[0].data!.items[0].token);
  });

  test.each(["done", "canceled"])(
    "closing as %s clears the claim and reopening does not restore it",
    async (status) => {
      const plan = await readyPlan(`claim closed ${status}`);
      await claim([plan.id]);
      await client.tool("apply", {
        ops: [
          ...(status === "done"
            ? [{ op: "mark_goal_achieved", id: plan.id, goal: plan.goals[0].id, evidence: "ran" }]
            : []),
          { op: "close", id: plan.id, status, message: "closed work" },
        ],
      });
      expect((await show(plan.id)).claimed ?? false).toBe(false);
      await refuses("claim", { ids: [plan.id] }, "validation");
      await client.tool("reopen", { id: plan.id, message: "resume work" });
      expect((await show(plan.id)).claimed ?? false).toBe(false);
      await claim([plan.id], undefined, agentB);
      await release([plan.id]);
    },
  );

  test("blocked work can be claimed but include_claimed does not make it ready", async () => {
    const blocked = await client.write<Thing>("create", {
      title: "blocked claimed plan",
      type: "plan",
    });
    expect(blocked.frontier).toBe("blocked");
    const [held] = await claim([blocked.id]);
    expect((await show(blocked.id)).claimed).toBe(true);
    expect(await ready(blocked.id, true)).toEqual([]);
    await release([blocked.id], held.token);
  });

  test("deleted server-returned ids are refused by claim and release", async () => {
    const plan = await readyPlan("deleted claimed plan");
    const [held] = await claim([plan.id]);
    await client.tool("delete", { id: plan.id });
    await refuses("claim", { ids: [plan.id] }, "not_found");
    await refuses("release", { ids: [plan.id], token: held.token }, "not_found");
  });
});

const leaseMs = 30 * 60 * 1000;

/** Moves the stored expiry of the claims on ids into the past, as if 30 minutes went by. */
function expire(ids: ID[]) {
  const db = new DatabaseSync(join(server.store, "projects", `${server.project}.db`), {
    timeout: 5_000,
  });
  try {
    const update = db.prepare("UPDATE claims SET expires_at = ? WHERE thing_id = ?");
    for (const id of ids) update.run(Date.now() - 1_000, Number(id));
  } finally {
    db.close();
  }
}

/** Asserts a claim expires a full lease after `since`, the time just before the call that set it. */
function expectLeaseFrom(claim: Thing["claim"], since: number) {
  expect(claim).toBeDefined();
  const expires = Date.parse(claim!.expires_at);
  expect(expires).toBeGreaterThanOrEqual(since + leaseMs);
  expect(expires).toBeLessThan(Date.now() + leaseMs + 1);
}

async function readyRows(args: Record<string, unknown>): Promise<Thing[]> {
  return (await client.tool<{ items: Thing[] }>("ready", { fields: ["id", "claim"], ...args }))
    .items;
}

describe("claim leases", () => {
  test("a claim expires 30 minutes after it was taken, and show and ready report it", async () => {
    const a = await readyPlan("lease a");
    const b = await readyPlan("lease b");
    const claims = await claim([a.id, b.id]);
    for (const held of claims) {
      expect(Date.parse(held.expires_at) - Date.parse(held.claimed_at)).toBe(leaseMs);
      expect((await show(held.thing_id)).claim).toEqual({
        claimed_by: held.claimed_by,
        claimed_at: held.claimed_at,
        expires_at: held.expires_at,
      });
    }
    const rows = await readyRows({ targets: [a.id], include_claimed: true });
    expect(rows).toEqual([
      {
        id: a.id,
        claim: {
          claimed_by: claims[0].claimed_by,
          claimed_at: claims[0].claimed_at,
          expires_at: claims[0].expires_at,
        },
      },
    ]);
    await release([a.id, b.id], claims[0].token);
  });

  test("add_comment with another token or none on a claimed thing leaves the holder's claim untouched", async () => {
    const held = await readyPlan("held by A");
    const other = await readyPlan("held by B");
    const [mine] = await claim([held.id]);
    const [theirs] = await claim([other.id], undefined, agentB);
    const before = (await show(held.id)).claim;
    for (const token of [theirs.token, undefined]) {
      await client.tool(
        "add_comment",
        { id: held.id, body: "a note on work someone else holds", ...(token ? { token } : {}) },
        agentB,
      );
    }
    const after = await show(held.id);
    expect(after.claimed).toBe(true);
    expect(after.claim).toEqual(before);
    await release([held.id], mine.token);
    await release([other.id], theirs.token, agentB);
  });

  // Expiring a claim edits the store's file, which a hosted store has none of.
  test.skipIf(hosted)(
    "an expired claim frees its thing; its token renews it until another caller takes it",
    async () => {
      const a = await readyPlan("expiring a");
      const b = await readyPlan("expiring b");
      const unrelated = await readyPlan("unrelated");
      const claims = await claim([a.id, b.id]);
      const token = claims[0].token;

      expire([a.id, b.id]);
      expect((await ready(a.id)).map((thing) => thing.id)).toEqual([a.id]);
      expect((await ready(b.id)).map((thing) => thing.id)).toEqual([b.id]);
      for (const id of [a.id, b.id]) {
        const shown = await show(id);
        expect(shown.claimed).toBeUndefined();
        expect(shown.claim).toBeUndefined();
      }

      // ready with the token renews both and marks them as the token's.
      let since = Date.now();
      const mine = await readyRows({ targets: [a.id, b.id], include_claimed: true, token });
      expect(mine.map((row) => row.id)).toEqual([a.id, b.id]);
      for (const row of mine) {
        expect(row.claim).toMatchObject({
          claimed_at: claims.find((held) => held.thing_id === row.id)!.claimed_at,
          yours: true,
        });
        expectLeaseFrom(row.claim, since);
      }
      expect(await ready(a.id)).toEqual([]);
      expect(await ready(b.id)).toEqual([]);

      // A write carrying the token, on any thing, renews them too.
      expire([a.id, b.id]);
      since = Date.now();
      await client.tool("add_comment", { id: unrelated.id, body: "still working", token });
      for (const id of [a.id, b.id]) {
        const shown = await show(id);
        expect(shown.claimed).toBe(true);
        expectLeaseFrom(shown.claim, since);
      }

      // Once another caller takes one over, the old token gets claim_held on it.
      expire([a.id, b.id]);
      const [taken] = await claim([a.id], undefined, agentB);
      const again = await client.tool<{ items: Claim[]; errors: Array<{ id: ID; code: string }> }>(
        "claim",
        { ids: [a.id, b.id], token },
      );
      expect(again.items.map((item) => item.thing_id)).toEqual([b.id]);
      expect(again.errors).toEqual([expect.objectContaining({ id: a.id, code: "claim_held" })]);
      await release([a.id], taken.token, agentB);
      await release([b.id], token);
    },
  );

  test.skipIf(hosted)("apply takes one token for the call, and its ops take none", async () => {
    const held = await readyPlan("held across apply");
    const note = await client.write<Thing>("create", { title: "apply target" });
    const [mine] = await claim([held.id]);
    expire([held.id]);
    const since = Date.now();
    await client.tool("apply", {
      ops: [{ op: "add_comment", id: note.id, body: "batched" }],
      token: mine.token,
    });
    expectLeaseFrom((await show(held.id)).claim, since);
    const refused = await client.callTool("apply", {
      ops: [{ op: "add_comment", id: note.id, body: "x", token: mine.token }],
    });
    expect(refused.refusal).toMatchObject({ code: "validation" });
    await release([held.id], mine.token);
  });

  test("a token the server couldn't have issued is refused by writes, apply and ready", async () => {
    const note = await client.write<Thing>("create", { title: "bad token target" });
    for (const [tool, args] of [
      ["add_comment", { id: note.id, body: "never lands" }],
      ["update", { id: note.id, title: "never lands" }],
      ["apply", { ops: [{ op: "update", id: note.id, title: "never lands" }] }],
      ["ready", {}],
    ] as const) {
      const result = await client.callTool(tool, { ...args, token: "none" });
      expect(result.refusal, tool).toMatchObject({ code: "validation", path: "token" });
    }
    const shown = await client.tool<{ items: Array<{ title: string; comments?: unknown[] }> }>(
      "show",
      { ids: [note.id] },
    );
    expect(shown.items[0].title).toBe("bad token target");
    expect(shown.items[0].comments).toBeUndefined();
  });
});
