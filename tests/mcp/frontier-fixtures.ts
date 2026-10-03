import { expect } from "vitest";
import { readyFields, type MCPClient } from "./client.js";
import { closeThing, stampGoal } from "./lifecycle-fixtures.js";

export type ID = string | number;
export type Verdict = "approved" | "rejected" | "achieved" | "unmet";
export interface Goal {
  id: ID;
  outcome: string;
  verification: string;
  position: number;
  state: "declared" | "approved" | "achieved";
  verdict?: Verdict;
  description?: string;
}
export interface Thing {
  id: ID;
  title: string;
  body?: string;
  type: "note" | "task" | "plan";
  status: "open" | "done" | "canceled";
  frontier: "open" | "ready" | "blocked" | "reviewable" | "done" | "canceled";
  frontier_reasons?: { thing_id: ID; type: string }[];
  goals?: Goal[];
  claimed?: boolean;
  session?: string;
  claim?: { claimed_by?: string; claimed_at: string; expires_at: string; yours?: boolean };
  unblocks?: number;
  children?: Thing[];
  edges?: { outgoing?: { child_of?: { id: ID }[]; relates_to?: { id: ID }[] } };
  parent_ids?: ID[];
  ancestor_ids?: ID[];
  comments?: { id: ID; title?: string; body: string; created_at?: string; created_by?: string }[];
  effects?: { relation: string; record: { id: ID; linked_to?: ID; removed_parents?: ID[] } }[];
  skipped?: { id: ID; reason: string }[];
}
export interface Items<T> {
  items: T[];
}
/** An ancestor show sends once per call; a skipped one has only id, title and updated_at. */
export interface Ancestor {
  id: ID;
  title: string;
  type?: Thing["type"];
  status?: Thing["status"];
  body?: string;
  goals?: { id: ID; outcome: string; state: Goal["state"] }[];
  updated_at: string;
  comments?: NonNullable<Thing["comments"]>;
  children?: { id: ID; title: string; status: Thing["status"] }[];
}
export interface ShowResult extends Items<Thing> {
  ancestors?: Ancestor[];
}

export async function show(client: MCPClient, id: ID): Promise<Thing> {
  const result = await client.tool<Items<Thing>>("show", { ids: [id] });
  expect(result.items).toHaveLength(1);
  return result.items[0];
}

export async function plan(
  client: MCPClient,
  title: string,
  verdict?: Verdict,
  body?: string,
): Promise<Thing> {
  const created = await client.write<Thing>("create", {
    title,
    type: "plan",
    ...(body === undefined ? {} : { body }),
    goals: [{ outcome: `${title} shipped`, verification: `${title} check passes` }],
  });
  if (verdict) return stamp(client, created, verdict);
  return created;
}

export async function stamp(
  client: MCPClient,
  thing: Thing,
  verdict: Verdict,
  description?: string,
): Promise<Thing> {
  expect(thing.goals).toHaveLength(1);
  return stampGoal<Thing>(client, thing.id, thing.goals![0].id, verdict, description);
}

export function link(client: MCPClient, source: ID, target: ID, type = "child_of") {
  return client.tool("link", { source, target, type });
}

export async function note(client: MCPClient, title: string, parent?: ID): Promise<Thing> {
  const created = await client.write<Thing>("create", { title, type: "note" });
  if (parent !== undefined) await link(client, created.id, parent);
  return show(client, created.id);
}

export function task(client: MCPClient, title: string, parent: ID): Promise<Thing> {
  return client.write<Thing>("create", { title, type: "task", parent });
}

export function close(client: MCPClient, id: ID, status: "done" | "canceled" = "done") {
  return closeThing<Thing>(client, id, status);
}

export async function ready(
  client: MCPClient,
  targets?: ID[],
  includeClaimed = false,
): Promise<Thing[]> {
  return (
    await client.tool<Items<Thing>>("ready", {
      ...(targets ? { targets } : {}),
      include_claimed: includeClaimed,
      fields: readyFields,
    })
  ).items;
}

export function expectIDs(rows: { id: ID }[], ids: ID[]) {
  expect(rows.map((row) => row.id)).toHaveLength(ids.length);
  expect(rows.map((row) => row.id)).toEqual(expect.arrayContaining(ids));
}

export function expectFrontier(
  thing: Thing,
  frontier: Thing["frontier"],
  reasons: NonNullable<Thing["frontier_reasons"]> = [],
) {
  expect(thing.frontier).toBe(frontier);
  const actual = thing.frontier_reasons ?? [];
  expect(actual).toHaveLength(reasons.length);
  expect(actual).toEqual(expect.arrayContaining(reasons));
}

export async function expectRefusal(
  client: MCPClient,
  name: string,
  args: Record<string, unknown>,
  code: string,
) {
  const result = await client.callTool(name, args);
  expect(result.isError).toBe(true);
  expect(result.refusal).toMatchObject({ code });
  return result;
}
