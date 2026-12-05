// Requests through the real Worker's fetch handler in workerd. The test
// supplies the execution context Cloudflare Access would populate at the edge.
import { SqliteClient } from "@effect/sql-sqlite-do";
import type { Snapshot } from "@rotta/core";
import { migrationKeys } from "@rotta/core/testing";
import { createExecutionContext, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { Effect } from "effect";
import type { SqlClient } from "effect/sql/SqlClient";
import { expect } from "vitest";

import worker from "../src/worker.ts";

export const origin = "https://rotta.example";

export const accessContext = (
  getIdentity?: CloudflareAccessContext["getIdentity"],
): ExecutionContext => {
  const ctx = createExecutionContext();
  if (getIdentity !== undefined) {
    Object.defineProperty(ctx, "access", { value: { aud: "test", getIdentity } });
  }
  return ctx;
};

/** The email Cloudflare Access verified, if any. */
type Auth = string | undefined;

export const request = (
  method: string,
  path: string,
  email: Auth,
  body?: unknown,
  headers: Record<string, string> = {},
) =>
  worker.fetch(
    new Request(`${origin}${path}`, {
      method,
      redirect: "manual",
      headers: {
        ...(body === undefined ? {} : { "content-type": "application/json" }),
        ...headers,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
    env,
    accessContext(email === undefined ? undefined : async () => ({ email })),
  );

/** An MCP request, as Claude Code sends one on the 2026-07-28 protocol. */
export const mcp = (
  auth: Auth,
  project: string,
  method: string,
  params: Record<string, unknown> = {},
  headers: Record<string, string> = {},
) =>
  request(
    "POST",
    "/mcp",
    auth,
    {
      jsonrpc: "2.0",
      id: 1,
      method,
      params: {
        ...params,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientInfo": { name: "claude-code", version: "test" },
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    },
    {
      accept: "application/json, text/event-stream",
      "x-rotta-project": project,
      "mcp-protocol-version": "2026-07-28",
      "mcp-method": method,
      ...headers,
    },
  );

export const tool = (
  auth: Auth,
  project: string,
  name: string,
  args: unknown,
  headers: Record<string, string> = {},
) => mcp(auth, project, "tools/call", { name, arguments: args }, { "mcp-name": name, ...headers });

export const toolResult = async <T>(response: Response) => {
  expect(response.status, await response.clone().text()).toBe(200);
  const envelope = (await response.json()) as {
    result: { isError?: boolean; content: Array<{ text: string }> };
  };
  expect(envelope.result.isError ?? false).toBe(false);
  return JSON.parse(envelope.result.content[0]!.text) as T;
};

/** Starts a project with MCP's create_project, from a request that names none. */
export const createProject = async (auth: Auth, project: string) =>
  toolResult<{ project: string; created: boolean }>(
    await tool(auth, "", "create_project", { project }),
  );

/**
 * Runs a directory operation (`Directory` in @rotta/core) in the Directory
 * object, on its storage: for what the hosted server has no route for, such
 * as adding an alias.
 */
export const onDirectory = <A, E>(operation: Effect.Effect<A, E, SqlClient>) =>
  runInDurableObject(env.Directory.getByName("directory"), (_instance, state) =>
    Effect.runPromise(Effect.provide(operation, SqliteClient.layer({ storage: state.storage }))),
  );

/** The tables in a project object's storage, which it has once its project has a database. */
export const storedTables = (project: string) =>
  runInDurableObject(env.Project.getByName(project), (_instance, state) =>
    state.storage.sql
      .exec<{ name: string }>(
        "SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE '\\_cf\\_%' ESCAPE '\\'",
      )
      .toArray()
      .map((row) => row.name),
  );

interface ListedProject {
  project: string;
  aliases: string[];
  counts?: {
    needs_you: number;
    reviewable: number;
    claimed: number;
    ready: number;
    inbox: number;
  };
  updated_at?: string;
}

/** The projects the dashboard lists, whole: with their aliases, counts and last change. */
export const listedWhole = async (auth: Auth) => {
  const response = await request("GET", "/_/projects", auth);
  expect(response.status, await response.clone().text()).toBe(200);
  return ((await response.json()) as { projects: Array<ListedProject> }).projects;
};

/** The projects the dashboard lists, with their aliases. */
export const listed = async (auth: Auth) =>
  (await listedWhole(auth)).map(({ project, aliases }) => ({ project, aliases }));

/** A dashboard's api/changes WebSocket, open, with the data versions it has received. */
export interface Changes {
  readonly socket: WebSocket;
  /** The next data version the socket receives, or one it received and no call took yet. */
  readonly next: () => Promise<number>;
}

/** Takes the client end of an accepted api/changes WebSocket, queueing what it receives. */
export const changesOf = (response: Response): Changes => {
  expect(response.status).toBe(101);
  const socket = response.webSocket!;
  socket.accept();
  const received: Array<number> = [];
  const waiting: Array<(version: number) => void> = [];
  socket.addEventListener("message", (event) => {
    const { data_version } = JSON.parse(event.data as string) as { data_version: number };
    const take = waiting.shift();
    if (take === undefined) received.push(data_version);
    else take(data_version);
  });
  return {
    socket,
    next: () => {
      const version = received.shift();
      if (version !== undefined) return Promise.resolve(version);
      return new Promise<number>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("no data version within 2s")), 2_000);
        waiting.push((value) => {
          clearTimeout(timer);
          resolve(value);
        });
      });
    },
  };
};

/** Opens a project's api/changes WebSocket through the Worker, as a page on its own site does. */
export const openChanges = (project: string, auth: Auth, headers: Record<string, string> = {}) =>
  request("GET", `/${project}/-/api/changes`, auth, undefined, {
    upgrade: "websocket",
    origin,
    ...headers,
  });

/** A content digest: any 16 bytes, the same in a thing and its summary. */
export const digest = {
  $base64: btoa(String.fromCharCode(...Array.from({ length: 16 }, (_, i) => i))),
};

/** A snapshot of a project with one plan, #7, whose stored summary is current. */
export const snapshot = (overrides: Partial<Snapshot> = {}): Snapshot => ({
  migrations: migrationKeys,
  tables: {
    counters: { columns: ["name", "value"], rows: [["things", 7]] },
    actors: { columns: ["id", "user"], rows: [[1, "local"]] },
    things: {
      columns: [
        "id",
        "type",
        "title",
        "body",
        "created_at",
        "created_by",
        "updated_at",
        "updated_by",
        "content_digest",
      ],
      rows: [[7, "plan", "Imported plan", "why", 1, 1, 1, 1, digest]],
    },
    summaries: {
      columns: ["thing_id", "text", "source_digest", "generated_by", "generated_at"],
      rows: [[7, "The imported plan in brief", digest, "test", 1]],
    },
  },
  ...overrides,
});
