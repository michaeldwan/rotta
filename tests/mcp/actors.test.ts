import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { type Actor, createClient, post, projectHeaders, protocolVersion } from "./client.js";
import { agentActor, startServer, testOwner, type TestServer } from "./launcher.js";

// Who an MCP write is recorded as: the verified identity as user, clientInfo's name
// as agent, and the host, session and model the harness sends in
// X-Rotta-Host, X-Rotta-Session and X-Rotta-Model on each request.

type ID = string | number;
interface Thing {
  id: ID;
  created_by?: Actor;
  updated_by?: Actor;
  comments?: { created_by?: Actor }[];
}

const pi = { name: "pi", version: "actors-suite" };
const harness = {
  "X-Rotta-Host": "laptop",
  "X-Rotta-Session": "session-1",
  "X-Rotta-Model": "anthropic/claude-opus-5",
};

let server: TestServer;
beforeAll(async () => {
  server = await startServer();
});
afterAll(async () => {
  await server?.stop();
});

async function created(headers: Record<string, string>, title: string): Promise<Thing> {
  const client = createClient(server.url, server.project, headers);
  const { id } = await client.tool<Thing>("create", { title }, pi);
  return show(id);
}

async function show(id: ID): Promise<Thing> {
  const client = createClient(server.url, server.project);
  const { items } = await client.tool<{ items: Thing[] }>("show", { ids: [id] });
  return items[0];
}

describe("an MCP write's actor", () => {
  test("carries the owner, the client's agent and the harness's host, session and model", async () => {
    const thing = await created(harness, "actors: every part");
    const every = {
      user: testOwner,
      host: "laptop",
      agent: "pi",
      model: "anthropic/claude-opus-5",
      session: "session-1",
    };
    expect(thing.created_by).toEqual(every);
    expect(thing.updated_by).toEqual(every);

    // Another connection's write, a comment and a claim carry its own parts.
    const other = createClient(server.url, server.project, {
      "X-Rotta-Host": "desktop",
      "X-Rotta-Session": "session-2",
    });
    const agent = { name: "claude-code", version: "actors-suite" };
    await other.tool("update", { id: thing.id, title: "actors: updated" }, agent);
    await other.tool("add_comment", { id: thing.id, body: "a comment" }, agent);
    const second = { user: testOwner, host: "desktop", agent: "claude-code", session: "session-2" };
    const updated = await show(thing.id);
    expect(updated.created_by).toEqual(every);
    expect(updated.updated_by).toEqual(second);
    expect(updated.comments?.[0]?.created_by).toEqual(second);
  });

  test("leaves out each part whose header is missing or blank", async () => {
    expect((await created({}, "actors: no headers")).created_by).toEqual(agentActor("pi"));
    expect((await created({ "X-Rotta-Host": "laptop" }, "actors: host only")).created_by).toEqual({
      user: testOwner,
      host: "laptop",
      agent: "pi",
    });
    expect(
      (
        await created(
          { "X-Rotta-Session": "session-3", "X-Rotta-Model": "openai/gpt" },
          "actors: session and model",
        )
      ).created_by,
    ).toEqual({ user: testOwner, agent: "pi", model: "openai/gpt", session: "session-3" });
    expect(
      (
        await created(
          { "X-Rotta-Host": "", "X-Rotta-Session": "   ", "X-Rotta-Model": " openai/gpt " },
          "actors: blank headers",
        )
      ).created_by,
    ).toEqual({ user: testOwner, agent: "pi", model: "openai/gpt" });
  });

  test("a claim records the request's parts as its claimed_by", async () => {
    const client = createClient(server.url, server.project, harness);
    const plan = await client.tool<Thing>("create", {
      title: "actors: claimed",
      type: "plan",
      goals: [{ outcome: "done", verification: "check" }],
    });
    await client.tool("approve_goals", { id: plan.id });
    const { items } = await client.tool<{ items: { claimed_by: Actor }[] }>(
      "claim",
      { ids: [plan.id] },
      pi,
    );
    expect(items[0].claimed_by).toEqual({
      user: testOwner,
      host: "laptop",
      agent: "pi",
      model: "anthropic/claude-opus-5",
      session: "session-1",
    });
  });

  test("reads the headers on each request of a 2025-11-25 session, not only at initialize", async () => {
    const send = (body: unknown, headers: Record<string, string>) =>
      post(server.url, body, { ...projectHeaders(server.project), ...headers });
    const initialized = await send(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: pi },
      },
      { "X-Rotta-Host": "at-initialize", "X-Rotta-Session": "session-0" },
    );
    expect(initialized.status).toBe(200);
    await initialized.text();
    const session = initialized.headers.get("Mcp-Session-Id")!;
    const headers = { "MCP-Protocol-Version": "2025-11-25", "Mcp-Session-Id": session };
    const notified = await send({ jsonrpc: "2.0", method: "notifications/initialized" }, headers);
    await notified.text();
    expect(notified.status).toBe(202);

    const called = await send(
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "create", arguments: { title: "actors: legacy session" } },
      },
      { ...headers, "X-Rotta-Host": "on-call" },
    );
    expect(called.status).toBe(200);
    const call = (await called.json()) as { result: { content: { text: string }[] } };
    const thing = JSON.parse(call.result.content[0].text) as Thing;
    expect((await show(thing.id)).created_by).toEqual({
      user: testOwner,
      host: "on-call",
      agent: "pi",
    });
  });
});

describe("a Codex write's actor", () => {
  // Codex connects as codex-mcp-client and can't send a session or model
  // header; each tool call carries both in its x-codex-turn-metadata _meta.
  const codex = { name: "codex-mcp-client", version: "actors-suite" };
  const turnMetadata = (session: string) => ({
    "x-codex-turn-metadata": {
      session_id: session,
      thread_id: session,
      turn_id: "turn-1",
      model: "gpt-5.5",
    },
  });

  test("is agent codex, with the session and model from the tool call's turn metadata", async () => {
    const send = (body: unknown, headers: Record<string, string> = {}) =>
      post(server.url, body, {
        ...projectHeaders(server.project),
        "X-Rotta-Host": "laptop",
        ...headers,
      });
    const initialized = await send({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: codex },
    });
    expect(initialized.status).toBe(200);
    await initialized.text();
    const session = initialized.headers.get("Mcp-Session-Id")!;
    const headers = { "MCP-Protocol-Version": "2025-11-25", "Mcp-Session-Id": session };
    const notified = await send({ jsonrpc: "2.0", method: "notifications/initialized" }, headers);
    await notified.text();

    const create = async (id: number, title: string, extra: Record<string, string> = {}) => {
      const called = await send(
        {
          jsonrpc: "2.0",
          id,
          method: "tools/call",
          params: {
            name: "create",
            arguments: { title },
            _meta: { callId: `call-${id}`, ...turnMetadata("codex-session") },
          },
        },
        { ...headers, ...extra },
      );
      expect(called.status).toBe(200);
      const call = (await called.json()) as { result: { content: { text: string }[] } };
      return show((JSON.parse(call.result.content[0].text) as Thing).id);
    };

    expect((await create(2, "actors: codex")).created_by).toEqual({
      user: testOwner,
      host: "laptop",
      agent: "codex",
      model: "gpt-5.5",
      session: "codex-session",
    });
    // A session or model header still comes first.
    expect(
      (await create(3, "actors: codex with headers", { "X-Rotta-Session": "from-header" }))
        .created_by,
    ).toEqual({
      user: testOwner,
      host: "laptop",
      agent: "codex",
      model: "gpt-5.5",
      session: "from-header",
    });
  });
});

describe("an Antigravity write's actor", () => {
  test("records agent antigravity and session from _meta antigravity.google/conversation_id", async () => {
    const client = createClient(server.url, server.project, { "X-Rotta-Host": "studio" });
    const { id } = await client.tool<Thing>(
      "create",
      { title: "actors: antigravity" },
      { name: "antigravity-client", version: "v1.0.0" },
    );
    expect((await show(id)).created_by).toEqual({
      user: testOwner,
      host: "studio",
      agent: "antigravity",
    });

    const callWithMeta = async (reqId: number, extra: Record<string, string> = {}) => {
      const response = await post(
        server.url,
        {
          jsonrpc: "2.0",
          id: reqId,
          method: "tools/call",
          params: {
            name: "create",
            arguments: { title: `actors: antigravity ${reqId}` },
            _meta: {
              "io.modelcontextprotocol/protocolVersion": protocolVersion,
              "io.modelcontextprotocol/clientInfo": {
                name: "antigravity-client",
                version: "v1.0.0",
              },
              "io.modelcontextprotocol/clientCapabilities": {},
              "antigravity.google/conversation_id": "agy-conv-123",
            },
          },
        },
        {
          ...projectHeaders(server.project),
          "MCP-Protocol-Version": protocolVersion,
          "Mcp-Method": "tools/call",
          "Mcp-Name": "create",
          "X-Rotta-Host": "studio",
          ...extra,
        },
      );
      expect(response.status).toBe(200);
      const body = (await response.json()) as { result: { content: { text: string }[] } };
      return show((JSON.parse(body.result.content[0].text) as Thing).id);
    };

    expect((await callWithMeta(1)).created_by).toEqual({
      user: testOwner,
      host: "studio",
      agent: "antigravity",
      session: "agy-conv-123",
    });
    expect((await callWithMeta(2, { "X-Rotta-Session": "from-header" })).created_by).toEqual({
      user: testOwner,
      host: "studio",
      agent: "antigravity",
      session: "from-header",
    });
  });
});
