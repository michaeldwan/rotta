import { expect } from "vitest";
import type { Actor, MCPClient } from "./client.js";

export type ID = string | number;
export interface Goal {
  id: ID;
  outcome: string;
  verification: string;
  position: number;
  state: string;
  stamp_actor?: Actor;
}
export interface Comment {
  id: ID;
  thing_id: ID;
  title?: string;
  body: string;
  created_by: Actor;
  created_at: string;
  from_status?: string;
  to_status?: string;
}
export interface Thing {
  id: ID;
  title: string;
  body: string;
  status: string;
  type: string;
  frontier: string;
  subtype?: string;
  tags?: string[];
  properties?: Record<string, unknown>;
  goals?: Goal[];
  comments?: Comment[];
  created_by: Actor;
  updated_by: Actor;
  created_at: string;
  updated_at: string;
  effects?: { relation: string; record: { id: ID; removed_parents?: ID[]; linked_to?: ID } }[];
  edges?: { outgoing?: Record<string, { id: ID }[]>; incoming?: Record<string, { id: ID }[]> };
}
export interface Tree extends Thing {
  children: Tree[];
}
export interface Items<T> {
  items: T[];
}

export const goal = {
  outcome: "MCP lifecycle outcome",
  verification: "MCP lifecycle verification",
};

export function createThing(client: MCPClient, title: string, args: Record<string, unknown> = {}) {
  return client.write<Thing>("create", { title, ...args });
}
export async function showThing(client: MCPClient, id: ID): Promise<Thing> {
  const result = await client.tool<Items<Thing>>("show", { ids: [id] });
  expect(result.items).toHaveLength(1);
  return result.items[0];
}
export async function parent(client: MCPClient, child: ID, target: ID) {
  await client.tool("link", { source: child, target, type: "child_of" });
}
export async function refuse(
  client: MCPClient,
  tool: string,
  args: Record<string, unknown>,
  code = "validation",
) {
  const result = await client.callTool(tool, args);
  expect(result.isError).toBe(true);
  expect(result.refusal).toMatchObject({ code });
  return result.refusal!;
}
export async function parents(client: MCPClient, id: ID) {
  return (await showThing(client, id)).edges?.outgoing?.child_of?.map((edge) => edge.id) ?? [];
}

/** The goal tool that records each verdict, and the input its text goes in. */
const verdictTools: Record<string, [tool: string, text: string]> = {
  approved: ["approve_goals", "reason"],
  rejected: ["reject_goal", "reason"],
  achieved: ["mark_goal_achieved", "evidence"],
  unmet: ["mark_goal_unmet", "evidence"],
};

/** The tool and arguments that stamp one goal of a plan with a verdict. */
export function stampCall(id: ID, goalId: ID, verdict: string, description?: string) {
  const [tool, field] = verdictTools[verdict]!;
  const text = description ?? (verdict === "approved" ? undefined : `${verdict} in the test`);
  return {
    tool,
    args: {
      id,
      ...(tool === "approve_goals" ? { goals: [goalId] } : { goal: goalId }),
      ...(text === undefined ? {} : { [field]: text }),
    },
  };
}

/** Stamps one goal of a plan with the tool for the verdict, returning the plan read back whole. */
export function stampGoal<T = Thing>(
  client: MCPClient,
  id: ID,
  goalId: ID,
  verdict: string,
  description?: string,
) {
  const { tool, args } = stampCall(id, goalId, verdict, description);
  return client.write<T>(tool, args);
}

/** Closes a thing with a message, returning it read back whole. */
export function closeThing<T = Thing>(
  client: MCPClient,
  id: ID,
  status: "done" | "canceled" = "done",
  message = `Work ${status}`,
) {
  return client.write<T>("close", { id, status, message });
}
