import { expect } from "vitest";
import type { MCPClient } from "./client.js";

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
  claimed_at?: string;
  unblocks?: number;
  children?: Thing[];
  edges?: { outgoing?: { child_of?: { id: ID }[]; relates_to?: { id: ID }[] } };
  inherited_context?: (
    | { id: ID; title: string; body: string }
    | { kind: "comment"; comment_id: ID; thing_id: ID; title: string; body: string }
  )[];
  siblings?: { id: ID; title: string }[];
  comments?: { id: ID; body: string }[];
  effects?: { relation: string; record: { id: ID; linked_to?: ID; removed_parents?: ID[] } }[];
}
export interface Items<T> {
  items: T[];
}

export async function show(client: MCPClient, id: ID): Promise<Thing> {
  const result = await client.tool<Items<Thing>>("show", { ids: [id], fields: "all" });
  expect(result.items).toHaveLength(1);
  return result.items[0];
}

export async function plan(
  client: MCPClient,
  title: string,
  verdict?: Verdict,
  body?: string,
): Promise<Thing> {
  const created = await client.tool<Thing>("new", {
    title,
    type: "plan",
    ...(body === undefined ? {} : { body }),
    goals: [{ outcome: `${title} shipped`, verification: `${title} check passes` }],
    fields: "all",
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
  return client.tool<Thing>("update", {
    id: thing.id,
    goals: [
      {
        id: thing.goals![0].id,
        stamp: { verdict, ...(description === undefined ? {} : { description }) },
      },
    ],
    fields: "all",
  });
}

export function link(client: MCPClient, source: ID, target: ID, type = "child_of") {
  return client.tool("link", { source, target, type });
}

export async function note(client: MCPClient, title: string, parent?: ID): Promise<Thing> {
  const created = await client.tool<Thing>("new", { title, type: "note", fields: "all" });
  if (parent !== undefined) await link(client, created.id, parent);
  return show(client, created.id);
}

// Retype only after linking: a live task needs a task or plan parent.
export async function task(client: MCPClient, title: string, parent: ID): Promise<Thing> {
  const created = await note(client, title, parent);
  return client.tool<Thing>("update", { id: created.id, type: "task", fields: "all" });
}

export function close(client: MCPClient, id: ID, status: "done" | "canceled" = "done") {
  return client.tool<Thing>("update", { id, status, message: `Work ${status}`, fields: "all" });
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
      fields: "all",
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
  expect(result.errors).toEqual([expect.objectContaining({ code })]);
  return result;
}
