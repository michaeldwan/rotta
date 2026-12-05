import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { createProject, tool, toolResult } from "./helpers.ts";

const user = "claimer@example.com";
const otherUser = "other-claimer@example.com";
const project = "claim-expiry";
interface Thing {
  id: number;
  claimed?: boolean;
  claim?: { claimed_at: string; expires_at: string; yours?: boolean };
}
interface Claim {
  thing_id: number;
  token: string;
  claimed_at: string;
}

const call = <T>(name: string, args: unknown, actor = user) =>
  tool(actor, project, name, args).then(toolResult<T>);

beforeAll(() => createProject(user, project));

const readyPlan = async (title: string) => {
  const plan = await call<Thing>("create", {
    title,
    type: "plan",
    goals: [{ outcome: "work complete", verification: "check work" }],
  });
  await call("approve_goals", { id: plan.id });
  return plan;
};
const claim = async (ids: number[], actor = user) =>
  (await call<{ items: Claim[] }>("claim", { ids }, actor)).items;
const release = (ids: number[], token: string, actor = user) =>
  call("release", { ids, token }, actor);
const show = async (id: number) =>
  (await call<{ items: Thing[] }>("show", { ids: [id] })).items[0]!;
const readyRows = async (args: Record<string, unknown>) =>
  (await call<{ items: Thing[] }>("ready", { ...args, fields: ["id", "claim"] })).items;
const ready = (id: number) => readyRows({ targets: [id] });

/** Moves the stored expiry of the claims on ids into the past, as if 30 minutes went by. */
const expire = (ids: number[]) =>
  runInDurableObject(env.Project.getByName(project), (_instance, state) => {
    for (const id of ids)
      state.storage.sql.exec(
        "UPDATE claims SET expires_at = ? WHERE thing_id = ?",
        Date.now() - 1_000,
        id,
      );
  });

const leaseMs = 30 * 60 * 1000;

/** Asserts a claim expires a full lease after `since`, the time just before the call that set it. */
function expectLeaseFrom(claim: Thing["claim"], since: number) {
  expect(claim).toBeDefined();
  const expires = Date.parse(claim!.expires_at);
  expect(expires).toBeGreaterThanOrEqual(since + leaseMs);
  expect(expires).toBeLessThan(Date.now() + leaseMs + 1);
}

describe("claim expiry", () => {
  it("an expired claim frees its thing; its token renews it until another caller takes it", async () => {
    const a = await readyPlan("expiring a");
    const b = await readyPlan("expiring b");
    const unrelated = await readyPlan("unrelated");
    const claims = await claim([a.id, b.id]);
    const token = claims[0]!.token;

    await expire([a.id, b.id]);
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
    await expire([a.id, b.id]);
    since = Date.now();
    await call("add_comment", { id: unrelated.id, body: "still working", token });
    for (const id of [a.id, b.id]) {
      const shown = await show(id);
      expect(shown.claimed).toBe(true);
      expectLeaseFrom(shown.claim, since);
    }

    // Once another caller takes one over, the old token gets claim_held on it.
    await expire([a.id, b.id]);
    const [taken] = await claim([a.id], otherUser);
    const again = await call<{ items: Claim[]; errors: Array<{ id: number; code: string }> }>(
      "claim",
      { ids: [a.id, b.id], token },
    );
    expect(again.items.map((item) => item.thing_id)).toEqual([b.id]);
    expect(again.errors).toEqual([expect.objectContaining({ id: a.id, code: "claim_held" })]);
    await release([a.id], taken!.token, otherUser);
    await release([b.id], token);
  });

  it("apply takes one token for the call, and its ops take none", async () => {
    const held = await readyPlan("held across apply");
    const note = await call<Thing>("create", { title: "apply target" });
    const [mine] = await claim([held.id]);
    await expire([held.id]);
    const since = Date.now();
    await call("apply", {
      ops: [{ op: "add_comment", id: note.id, body: "batched" }],
      token: mine!.token,
    });
    expectLeaseFrom((await show(held.id)).claim, since);
    const response = await tool(user, project, "apply", {
      ops: [{ op: "add_comment", id: note.id, body: "x", token: mine!.token }],
    });
    expect(response.status).toBe(200);
    const { result } = (await response.json()) as {
      result: { isError?: boolean; content: Array<{ text: string }> };
    };
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0]!.text)).toMatchObject({ code: "validation" });
    await release([held.id], mine!.token);
  });
});
