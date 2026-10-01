import { expect } from "vitest";
import type { MCPClient } from "./client.js";

export type ID = string | number;
export interface Goal {
  id: ID;
  outcome: string;
  verification: string;
  position: number;
  state: string;
  stamp_actor?: string;
}
export interface Comment {
  id: ID;
  thing_id: ID;
  title?: string;
  body: string;
  created_by: string;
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
  created_by: string;
  updated_by: string;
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
  return client.tool<Thing>("new", { title, ...args, fields: "all" });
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
  expect(result.errors).toEqual([expect.objectContaining({ code })]);
  return result.errors[0];
}
export async function parents(client: MCPClient, id: ID) {
  return (await showThing(client, id)).edges?.outgoing?.child_of?.map((edge) => edge.id) ?? [];
}
