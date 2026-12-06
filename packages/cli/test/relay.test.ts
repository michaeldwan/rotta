// The relay (`rotta mcp`), in-process over an in-memory MCP transport, against
// a stand-in rotta server behind Cloudflare Access and its authorization
// server, given to the relay as its `fetch`. Every case runs in a scratch
// home (home.ts), so the config file and sign-ins it reads and writes are its
// own. tests/mcp/relay.test.ts runs it as a process against a real server.
import { pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  ListRootsRequestSchema,
  ToolListChangedNotificationSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { listTools, promptList, RottaToolkit } from "@rotta/server";
import { assert, describe, it } from "vitest";
import { saveSignIn, storedSignIn } from "../src/credentials.ts";
import { makeRelay, type RelayOptions } from "../src/relay.ts";
import { scratchHome, type ScratchHome } from "./home.ts";

const server = "https://rotta.test";
const url = `${server}/mcp`;
const issuer = "https://auth.test";

interface Seen {
  readonly method: string;
  readonly headers: Headers;
  readonly params: Record<string, unknown>;
}

/**
 * A rotta server at https://rotta.test behind Access: a request without one
 * of `tokens` is redirected to the Access login page. It answers
 * `server/discover` with instructions for the project its header names,
 * lists one tool and one prompt, and answers a tool call with its project,
 * name and arguments, or with `refusal` when given. Its authorization server
 * trades refresh token `r0` for access token `fresh`, which it then accepts
 * when `acceptRefreshed`.
 */
const standIn = (
  options: {
    readonly tokens?: ReadonlyArray<string>;
    readonly down?: boolean;
    readonly acceptRefreshed?: boolean;
    readonly refusal?: Record<string, unknown>;
  } = {},
) => {
  const seen: Array<Seen> = [];
  const refreshes: Array<string> = [];
  const tokens = new Set(options.tokens ?? ["good"]);
  const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
    if (options.down) {
      throw new TypeError("fetch failed", { cause: { code: "ECONNREFUSED" } });
    }
    const target = new URL(input instanceof Request ? input.url : input);
    if (target.origin === issuer) {
      const form = new URLSearchParams(String(init?.body));
      refreshes.push(form.get("refresh_token") ?? "");
      if (form.get("refresh_token") !== "r0") {
        return Response.json({ error: "invalid_grant" }, { status: 400 });
      }
      if (options.acceptRefreshed !== false) tokens.add("fresh");
      return Response.json({
        access_token: "fresh",
        token_type: "Bearer",
        expires_in: 300,
        refresh_token: "r1",
      });
    }
    const headers = new Headers(init?.headers);
    const bearer = headers.get("authorization")?.replace(/^Bearer /, "");
    if (bearer === undefined || !tokens.has(bearer)) {
      return new Response(null, {
        status: 302,
        headers: { location: "https://team.cloudflareaccess.com/cdn-cgi/access/login" },
      });
    }
    const body = JSON.parse(String(init?.body)) as {
      id: number;
      method: string;
      params: Record<string, unknown>;
    };
    seen.push({ method: body.method, headers, params: body.params });
    const project = headers.get("x-rotta-project");
    const result = (): Record<string, unknown> => {
      switch (body.method) {
        case "server/discover":
          return {
            instructions: `From the server.\n\n## Current context\n\n  project: ${project ?? "none"}${project === "missing" ? " (unknown)" : ""}\n`,
          };
        case "tools/list":
          return { tools: [{ name: "from_server", inputSchema: { type: "object" } }] };
        case "prompts/list":
          return { prompts: [{ name: "from_server" }] };
        case "prompts/get":
          return { messages: [{ role: "user", content: { type: "text", text: project ?? "" } }] };
        default: {
          const { name, arguments: args } = body.params as { name: string; arguments: unknown };
          return options.refusal
            ? { isError: true, content: [{ type: "text", text: JSON.stringify(options.refusal) }] }
            : {
                content: [
                  { type: "text", text: JSON.stringify({ project, name, arguments: args }) },
                ],
                structuredContent: { project, name, arguments: args },
              };
        }
      }
    };
    return Response.json({ jsonrpc: "2.0", id: body.id, result: result() });
  }) as typeof fetch;
  return { fetchFn, seen, refreshes };
};

/** Stores a sign-in for the stand-in with `access` expiring in `expiresIn` seconds. */
const signIn = (s: ScratchHome, access: string, expiresIn = 300) =>
  saveSignIn(
    url,
    {
      tokens: {
        access_token: access,
        token_type: "Bearer",
        expires_in: expiresIn,
        refresh_token: "r0",
      },
      clientId: "rotta-cli",
      issuer,
      metadata: {
        issuer,
        authorization_endpoint: `${issuer}/authorize`,
        token_endpoint: `${issuer}/token`,
        response_types_supported: ["code"],
      },
      resource: `${server}/`,
    },
    s.env,
  );

/** A relay for `dir` connected to an MCP client named `claude-code`. */
const connect = async (options: RelayOptions) => {
  const relay = await makeRelay({ harness: "claude-code", ...options });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await relay.connect(serverSide);
  const client = new Client({ name: "claude-code", version: "test" });
  await client.connect(clientSide);
  const call = async (
    name: string,
    args: Record<string, unknown> = {},
    meta?: Record<string, unknown>,
  ) => {
    const result = (await client.callTool({
      name,
      arguments: args,
      ...(meta ? { _meta: meta } : {}),
    })) as { isError?: boolean; content: Array<{ text: string }> };
    return {
      isError: result.isError === true,
      body: JSON.parse(result.content[0]!.text) as Record<string, string>,
    };
  };
  return { client, call, instructions: client.getInstructions() ?? "" };
};

const toolNames = (tools: ReadonlyArray<object>) =>
  tools.map((tool) => (tool as { name: unknown }).name);
const bundledNames = toolNames(listTools(RottaToolkit));

describe("rotta mcp", () => {
  it("forwards a call in the session's project with the harness's client, session, host and hooks", async () => {
    const s = await scratchHome();
    await s.writeConfig({
      url,
      hooks: { after_run: "Run the review — then stop" },
      harness: { "claude-code": { hooks: { after_task: "Check\nit" } } },
    });
    await signIn(s, "good");
    const fake = standIn();
    const dir = await s.directory("work");
    const { call, client, instructions } = await connect({
      cwd: dir,
      env: {
        ...s.env,
        ROTTA_PROJECT: "acme",
        ROTTA_HOST: "box",
        CLAUDE_CODE_SESSION_ID: "session-1",
      },
      fetchFn: fake.fetchFn,
    });
    assert.include(instructions, "From the server.");
    assert.include(instructions, "  project: acme (from ROTTA_PROJECT)");
    assert.include(instructions, `  server: ${url}`);
    assert.notInclude(instructions, "project: acme\n");

    const turn = { "x-codex-turn-metadata": { session_id: "t", model: "m" } };
    const result = await call("list", { fields: ["id"] }, turn);
    assert.deepStrictEqual(result, {
      isError: false,
      body: { project: "acme", name: "list", arguments: { fields: ["id"] } } as never,
    });
    const request = fake.seen.find((seen) => seen.method === "tools/call")!;
    const header = (name: string) => request.headers.get(name);
    assert.strictEqual(header("authorization"), "Bearer good");
    assert.strictEqual(header("mcp-protocol-version"), "2026-07-28");
    assert.strictEqual(header("mcp-method"), "tools/call");
    assert.strictEqual(header("mcp-name"), "list");
    assert.strictEqual(header("x-rotta-host"), "box");
    assert.strictEqual(header("x-rotta-session"), "session-1");
    const hooks = header("x-rotta-hooks")!;
    assert.match(hooks, /^[\x20-\x7e]+$/);
    assert.deepStrictEqual(JSON.parse(hooks), {
      after_task: "Check\nit",
      after_run: "Run the review — then stop",
    });
    const meta = request.params["_meta"] as Record<string, unknown>;
    assert.deepStrictEqual(meta["io.modelcontextprotocol/clientInfo"], {
      name: "claude-code",
      version: "test",
    });
    assert.strictEqual(meta["io.modelcontextprotocol/protocolVersion"], "2026-07-28");
    assert.deepStrictEqual(meta["x-codex-turn-metadata"], turn["x-codex-turn-metadata"]);

    assert.deepStrictEqual(toolNames((await client.listTools()).tools), ["from_server"]);
    assert.deepStrictEqual(toolNames((await client.listPrompts()).prompts), ["from_server"]);
    const prompt = await client.getPrompt({ name: "from_server" });
    assert.deepStrictEqual(prompt.messages[0]!.content, { type: "text", text: "acme" });
  });

  it("sends a call's `project` as its project, and refuses one that can't be a name", async () => {
    const s = await scratchHome();
    await s.writeConfig({ url });
    await signIn(s, "good");
    const fake = standIn();
    const { call } = await connect({
      cwd: await s.directory("work"),
      env: { ...s.env, ROTTA_PROJECT: "acme" },
      fetchFn: fake.fetchFn,
    });
    const other = await call("list", { project: "other" });
    assert.strictEqual(other.body["project"], "other");
    assert.deepStrictEqual(other.body["arguments"], { project: "other" } as never);
    const calls = () => fake.seen.filter((seen) => seen.method === "tools/call").length;
    const before = calls();
    const invalid = await call("list", { project: "../x" });
    assert.isTrue(invalid.isError);
    assert.strictEqual(invalid.body["code"], "validation");
    assert.strictEqual(invalid.body["path"], "project");
    assert.strictEqual(calls(), before);
  });

  it("without a project, sends none and adds the directory's fix to the server's refusal", async () => {
    const s = await scratchHome();
    await s.writeConfig({ url });
    await signIn(s, "good");
    const fake = standIn({
      refusal: {
        code: "no_project",
        message: "This session names no project.",
        fix: "Pass `project`.",
      },
    });
    const dir = await s.directory("plain");
    const { call, instructions } = await connect({ cwd: dir, env: s.env, fetchFn: fake.fetchFn });
    assert.include(instructions, "From the server.");
    assert.include(instructions, "  project: none. no project:");
    assert.include(instructions, `rotta config set project <name> --path ${dir}`);
    const refused = await call("ready");
    assert.isTrue(refused.isError);
    assert.strictEqual(refused.body["code"], "no_project");
    assert.include(refused.body["message"], "This session names no project.");
    assert.include(refused.body["fix"], "Pass `project`.");
    assert.include(refused.body["fix"], `rotta config set project <name> --path ${dir}`);
    assert.isNull(fake.seen.at(-1)!.headers.get("x-rotta-project"));
  });

  it("marks a session project the server doesn't have", async () => {
    const s = await scratchHome();
    await s.writeConfig({ url });
    await signIn(s, "good");
    const { instructions } = await connect({
      cwd: await s.directory("work"),
      env: { ...s.env, ROTTA_PROJECT: "missing" },
      fetchFn: standIn().fetchFn,
    });
    assert.include(
      instructions,
      "  project: missing (from ROTTA_PROJECT), which the server doesn't have",
    );
    assert.include(instructions, "create_project");
  });

  it("lists the bundled tools and prompts, and says how to fix each call, when signed out", async () => {
    const s = await scratchHome();
    await s.writeConfig({ url });
    const fake = standIn();
    const { call, client, instructions } = await connect({
      cwd: await s.directory("work"),
      env: { ...s.env, ROTTA_PROJECT: "acme" },
      fetchFn: fake.fetchFn,
    });
    assert.include(instructions, "  project: acme (from ROTTA_PROJECT)");
    assert.include(instructions, `rotta login ${server}`);
    assert.deepStrictEqual(toolNames((await client.listTools()).tools), bundledNames);
    assert.deepStrictEqual(toolNames((await client.listPrompts()).prompts), toolNames(promptList));
    const refused = await call("list");
    assert.strictEqual(refused.body["code"], "not_signed_in");
    assert.include(refused.body["fix"], `rotta login ${server}`);
    assert.lengthOf(fake.seen, 0);
    // A sign-in made while the session runs applies to its next call.
    await signIn(s, "good");
    // `prime`, which has no output schema for the client to hold the stand-in's answer to.
    assert.strictEqual((await call("prime")).body["project"], "acme");
    const failed = await client.getPrompt({ name: "triage" }).catch((error: Error) => error);
    assert.notInstanceOf(failed, Error);
  });

  it("refreshes a token Access refuses, once, and stores the rotated sign-in", async () => {
    const s = await scratchHome();
    await s.writeConfig({ url });
    await signIn(s, "revoked");
    const fake = standIn({ tokens: [] });
    const { call } = await connect({
      cwd: await s.directory("work"),
      env: { ...s.env, ROTTA_PROJECT: "acme" },
      fetchFn: fake.fetchFn,
    });
    // initialize's discovery refreshed it already.
    assert.deepStrictEqual(fake.refreshes, ["r0"]);
    assert.isFalse((await call("list")).isError);
    assert.strictEqual(fake.seen.at(-1)!.headers.get("authorization"), "Bearer fresh");
    const stored = storedSignIn(url, s.env)!;
    assert.strictEqual(stored.access_token, "fresh");
    assert.strictEqual(stored.refresh_token, "r1");
  });

  it("names rotta login when Access refuses the refreshed token too", async () => {
    const s = await scratchHome();
    await s.writeConfig({ url });
    await signIn(s, "revoked");
    const fake = standIn({ tokens: [], acceptRefreshed: false });
    const { call, client } = await connect({
      cwd: await s.directory("work"),
      env: { ...s.env, ROTTA_PROJECT: "acme" },
      fetchFn: fake.fetchFn,
    });
    const refused = await call("list");
    assert.strictEqual(refused.body["code"], "not_signed_in");
    assert.include(refused.body["message"], `the sign-in to ${server}`);
    assert.include(refused.body["fix"], `rotta login ${server}`);
    assert.deepStrictEqual(toolNames((await client.listTools()).tools), bundledNames);
    const failed = await client.getPrompt({ name: "triage" }).catch((error: Error) => error);
    assert.instanceOf(failed, Error);
    assert.include((failed as Error).message, `rotta login ${server}`);
  });

  it("lists the bundled tools, and says the server is unreachable, when it is", async () => {
    const s = await scratchHome();
    await s.writeConfig({ url });
    await signIn(s, "good");
    const { call, client, instructions } = await connect({
      cwd: await s.directory("work"),
      env: { ...s.env, ROTTA_PROJECT: "acme" },
      fetchFn: standIn({ down: true }).fetchFn,
    });
    assert.include(instructions, "couldn't be asked for its instructions");
    assert.include(instructions, "ECONNREFUSED");
    assert.deepStrictEqual(toolNames((await client.listTools()).tools), bundledNames);
    const refused = await call("list");
    assert.strictEqual(refused.body["code"], "server_unreachable");
    assert.include(refused.body["message"], "ECONNREFUSED");
    assert.include(refused.body["fix"], "rotta identify");
  });

  it("has the client list the server's tools once it answers after the bundled ones were listed", async () => {
    const s = await scratchHome();
    await s.writeConfig({ url });
    await signIn(s, "good");
    const down = standIn({ down: true }).fetchFn;
    const live = standIn().fetchFn;
    let up = false;
    const { client } = await connect({
      cwd: await s.directory("work"),
      env: { ...s.env, ROTTA_PROJECT: "acme" },
      fetchFn: ((input, init) => (up ? live : down)(input, init)) as typeof fetch,
      probeMs: 20,
    });
    let changed!: () => void;
    const notified = new Promise<void>((resolve) => (changed = resolve));
    client.setNotificationHandler(ToolListChangedNotificationSchema, () => changed());
    assert.deepStrictEqual(toolNames((await client.listTools()).tools), bundledNames);
    up = true;
    await notified;
    assert.deepStrictEqual(toolNames((await client.listTools()).tools), ["from_server"]);
    await client.close();
  });

  it("has the client list again when calls reach another server than the lists came from", async () => {
    const s = await scratchHome();
    /** Loopback servers, which need no sign-in, each listing a tool named for its port. */
    const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
      const port = new URL(String(input)).port;
      const body = JSON.parse(String(init?.body)) as { id: number; method: string };
      const result =
        body.method === "tools/list"
          ? { tools: [{ name: `tool_${port}`, inputSchema: { type: "object" } }] }
          : body.method === "server/discover"
            ? { instructions: "From the server." }
            : { content: [{ type: "text", text: "{}" }] };
      return Response.json({ jsonrpc: "2.0", id: body.id, result });
    }) as typeof fetch;
    const env = { ...s.env, ROTTA_PROJECT: "acme", ROTTA_MCP_URL: "http://127.0.0.1:1001/mcp" };
    const { client, call } = await connect({ cwd: await s.directory("work"), env, fetchFn });
    let changed!: () => void;
    const notified = new Promise<void>((resolve) => (changed = resolve));
    client.setNotificationHandler(ToolListChangedNotificationSchema, () => changed());
    assert.deepStrictEqual(toolNames((await client.listTools()).tools), ["tool_1001"]);
    env.ROTTA_MCP_URL = "http://127.0.0.1:1002/mcp";
    await call("tool_1001");
    await notified;
    assert.deepStrictEqual(toolNames((await client.listTools()).tools), ["tool_1002"]);
    await client.close();
  });

  it("tracks the tool and prompt lists apart, and counts an error answer as reaching a server", async () => {
    const s = await scratchHome();
    let up = false;
    let unknownTool = false;
    const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
      if (!up) throw new TypeError("fetch failed", { cause: { code: "ECONNREFUSED" } });
      const port = new URL(String(input)).port;
      const body = JSON.parse(String(init?.body)) as { id: number; method: string };
      if (body.method === "tools/call" && unknownTool) {
        return Response.json({
          jsonrpc: "2.0",
          id: body.id,
          error: { code: -32602, message: "Unknown tool" },
        });
      }
      const result =
        body.method === "tools/list"
          ? { tools: [{ name: `tool_${port}`, inputSchema: { type: "object" } }] }
          : body.method === "prompts/list"
            ? { prompts: [{ name: `prompt_${port}` }] }
            : { content: [{ type: "text", text: "{}" }] };
      return Response.json({ jsonrpc: "2.0", id: body.id, result });
    }) as typeof fetch;
    const env = { ...s.env, ROTTA_PROJECT: "acme", ROTTA_MCP_URL: "http://127.0.0.1:1001/mcp" };
    const { client, call } = await connect({ cwd: await s.directory("work"), env, fetchFn });
    let notified = 0;
    client.setNotificationHandler(ToolListChangedNotificationSchema, () => void (notified += 1));
    // Tools listed while the server is down; prompts once it's back.
    assert.deepStrictEqual(toolNames((await client.listTools()).tools), bundledNames);
    up = true;
    await client.listPrompts();
    // The client checks this result against the bundled schema and may reject it; the relay
    // has it list the tools again either way.
    await call("list").catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.strictEqual(notified, 1);
    assert.deepStrictEqual(toolNames((await client.listTools()).tools), ["tool_1001"]);
    // Another server that refuses the old tool still shows where calls go.
    env.ROTTA_MCP_URL = "http://127.0.0.1:1002/mcp";
    unknownTool = true;
    await call("tool_1001").catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.strictEqual(notified, 2);
    await client.close();
  });

  it("lists the bundled tools when the server doesn't answer in time", async () => {
    const s = await scratchHome();
    await s.writeConfig({ url });
    const { client } = await connect({
      cwd: await s.directory("work"),
      env: { ...s.env, ROTTA_PROJECT: "acme" },
      fetchFn: (() => new Promise<Response>(() => {})) as typeof fetch,
      discoverTimeoutMs: 50,
      listTimeoutMs: 50,
    });
    assert.deepStrictEqual(toolNames((await client.listTools()).tools), bundledNames);
  });

  it("starts with the bundled tools when the server's instructions aren't an object or are slow", async () => {
    const s = await scratchHome();
    await s.writeConfig({ url });
    await signIn(s, "good");
    const nullResult = (async (_input: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { id: number };
      return Response.json({ jsonrpc: "2.0", id: body.id, result: null });
    }) as typeof fetch;
    const odd = await connect({
      cwd: await s.directory("work"),
      env: { ...s.env, ROTTA_PROJECT: "acme" },
      fetchFn: nullResult,
    });
    assert.include(odd.instructions, "couldn't be asked for its instructions");
    assert.deepStrictEqual(toolNames((await odd.client.listTools()).tools), bundledNames);
    await odd.client.close();

    const slow = await connect({
      cwd: await s.directory("work"),
      env: { ...s.env, ROTTA_PROJECT: "acme" },
      fetchFn: (() => new Promise<Response>(() => {})) as typeof fetch,
      discoverTimeoutMs: 50,
    });
    assert.include(slow.instructions, "didn't send its instructions within 0.05 seconds");
  });

  it("says to check the URL when it answers with something other than MCP", async () => {
    const s = await scratchHome();
    await s.writeConfig({ url });
    await signIn(s, "good");
    // A server's dashboard API answering at the wrong path, with an `error` that isn't JSON-RPC's.
    const notMcp: typeof fetch = async () =>
      new Response(JSON.stringify({ error: "no project", code: "not_found" }), {
        status: 404,
        headers: { "content-type": "application/json" },
      });
    const { call } = await connect({
      cwd: await s.directory("work"),
      env: { ...s.env, ROTTA_PROJECT: "acme" },
      fetchFn: notMcp,
    });
    const refused = await call("list");
    assert.strictEqual(refused.body["code"], "server_error");
    assert.include(refused.body["message"], "HTTP 404");
    assert.notInclude(refused.body["message"], "undefined");
    assert.include(refused.body["fix"], "/mcp");
  });

  it("says how to set a server URL, and takes one set while the session runs", async () => {
    const s = await scratchHome();
    await signIn(s, "good");
    const fake = standIn();
    const { call, client, instructions } = await connect({
      cwd: await s.directory("work"),
      env: { ...s.env, ROTTA_PROJECT: "acme" },
      fetchFn: fake.fetchFn,
    });
    assert.include(instructions, "  server: none. no server URL");
    assert.include(instructions, "rotta config set url");
    assert.deepStrictEqual(toolNames((await client.listTools()).tools), bundledNames);
    const refused = await call("list");
    assert.strictEqual(refused.body["code"], "no_server_url");
    assert.include(refused.body["fix"], "rotta config set url");
    await s.writeConfig({ url });
    assert.strictEqual((await call("prime")).body["project"], "acme");
  });

  it("refuses calls naming the config file's error when the file is invalid", async () => {
    const s = await scratchHome();
    await s.writeConfig("{ not json");
    const { call, instructions } = await connect({
      cwd: await s.directory("work"),
      env: { ...s.env, ROTTA_PROJECT: "acme" },
      fetchFn: standIn().fetchFn,
    });
    assert.include(instructions, s.configFile);
    const refused = await call("list");
    assert.isTrue(refused.isError);
    assert.strictEqual(refused.body["code"], "invalid_config");
    assert.include(refused.body["message"], s.configFile);
    assert.include(refused.body["message"], "isn't JSON");
    assert.include(refused.body["fix"], "correct");
  });

  it("records pi's session and model from the variables its extension sets", async () => {
    const s = await scratchHome();
    await s.writeConfig({ url });
    await signIn(s, "good");
    const fake = standIn();
    const { call } = await connect({
      harness: "pi",
      cwd: await s.directory("work"),
      env: {
        ...s.env,
        ROTTA_PROJECT: "acme",
        PI_SESSION_ID: "pi-session",
        PI_PROVIDER: "anthropic",
        PI_MODEL: "claude-x",
        // Inherited from an outer Claude Code: --harness pi wins.
        CLAUDE_CODE_SESSION_ID: "outer",
      },
      fetchFn: fake.fetchFn,
    });
    await call("list");
    const request = fake.seen.at(-1)!;
    assert.strictEqual(request.headers.get("x-rotta-session"), "pi-session");
    assert.strictEqual(request.headers.get("x-rotta-model"), "anthropic/claude-x");
  });

  it("resolves Antigravity's active root without inheriting an earlier workspace, and keeps non-Antigravity clients on cwd", async () => {
    const s = await scratchHome();
    const startup = await s.directory("startup");
    const repoA = await s.directory("work", "alpha");
    const repoB = await s.directory("work", "beta");
    const unconfigured = await s.directory("work", "plain");
    await s.writeConfig({
      url,
      paths: {
        [repoA]: { project: "alpha" },
        [repoB]: { project: "beta" },
      },
    });
    await signIn(s, "good");
    const fake = standIn();

    const relay = await makeRelay({
      harness: "antigravity",
      cwd: startup,
      env: s.env,
      fetchFn: fake.fetchFn,
    });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await relay.connect(serverSide);

    let currentRoots = [startup, repoA];
    const client = new Client(
      { name: "antigravity-client", version: "1.0.0" },
      { capabilities: { roots: { listChanged: true } } },
    );
    client.setRequestHandler(ListRootsRequestSchema, async () => ({
      roots: currentRoots.map((dir) => ({ uri: pathToFileURL(dir).href })),
    }));
    await client.connect(clientSide);
    // Instructions note that calls without `project` follow the active workspace root.
    assert.include(client.getInstructions() ?? "", "active workspace root");

    const call = async (name: string) => {
      const result = (await client.callTool({ name, arguments: {} })) as {
        isError?: boolean;
        content: Array<{ text: string }>;
      };
      return {
        isError: result.isError === true,
        body: JSON.parse(result.content[0]!.text) as Record<string, string | null>,
      };
    };

    assert.strictEqual((await call("list")).body["project"], "alpha");

    // When a new session opens in another workspace, ACP appends it to roots.
    currentRoots = [startup, repoA, repoB];
    await client.sendRootsListChanged();
    assert.strictEqual((await call("list")).body["project"], "beta");

    // An unconfigured active workspace must not inherit an earlier workspace's project.
    currentRoots = [repoA, unconfigured];
    await client.sendRootsListChanged();
    assert.strictEqual((await call("list")).body["project"], null);

    // Non-Antigravity clients advertising roots keep their launch directory.
    const otherRelay = await makeRelay({
      harness: "claude-code",
      cwd: repoA,
      env: s.env,
      fetchFn: fake.fetchFn,
    });
    const [otherClientSide, otherServerSide] = InMemoryTransport.createLinkedPair();
    await otherRelay.connect(otherServerSide);
    const otherClient = new Client(
      { name: "claude-code", version: "1.0.0" },
      { capabilities: { roots: { listChanged: true } } },
    );
    otherClient.setRequestHandler(ListRootsRequestSchema, async () => ({
      roots: [repoA, repoB].map((dir) => ({ uri: pathToFileURL(dir).href })),
    }));
    await otherClient.connect(otherClientSide);
    const otherResult = (await otherClient.callTool({ name: "list", arguments: {} })) as {
      content: Array<{ text: string }>;
    };
    assert.strictEqual(JSON.parse(otherResult.content[0]!.text)["project"], "alpha");
  });

  it("ignores out-of-order roots replies, invalidates lists on server switch, and refuses stale workspaces", async () => {
    const s = await scratchHome();
    const repoA = await s.directory("work", "alpha");
    const repoB = await s.directory("work", "beta");
    const secondServer = "https://other.test";
    const secondUrl = `${secondServer}/mcp`;
    await s.writeConfig({
      url,
      paths: {
        [repoA]: { project: "alpha" },
        [repoB]: { project: "beta", url: secondUrl },
      },
    });
    await signIn(s, "good");
    await saveSignIn(
      secondUrl,
      {
        tokens: {
          access_token: "good",
          token_type: "Bearer",
          expires_in: 300,
          refresh_token: "r0",
        },
        clientId: "rotta-cli",
        issuer,
        metadata: {
          issuer,
          authorization_endpoint: `${issuer}/authorize`,
          token_endpoint: `${issuer}/token`,
          response_types_supported: ["code"],
        },
        resource: `${secondServer}/`,
      },
      s.env,
    );
    const fake = standIn();
    const relay = await makeRelay({
      harness: "antigravity",
      cwd: repoA,
      env: s.env,
      fetchFn: fake.fetchFn,
      listTimeoutMs: 150,
    });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await relay.connect(serverSide);

    let listChangedCount = 0;
    let mode: "alpha" | "slow-alpha" | "beta" | "fail" = "alpha";
    let releaseSlowAlpha: (() => void) | undefined;
    const client = new Client(
      { name: "antigravity-client", version: "1.0.0" },
      { capabilities: { roots: { listChanged: true } } },
    );
    client.setNotificationHandler(ToolListChangedNotificationSchema, () => {
      listChangedCount++;
    });
    client.setRequestHandler(ListRootsRequestSchema, async () => {
      if (mode === "fail") throw new Error("roots unavailable");
      if (mode === "slow-alpha") {
        await new Promise<void>((resolve) => {
          releaseSlowAlpha = resolve;
        });
        return { roots: [{ uri: pathToFileURL(repoA).href }] };
      }
      const dir = mode === "beta" ? repoB : repoA;
      return { roots: [{ uri: pathToFileURL(dir).href }] };
    });
    await client.connect(clientSide);

    // Seed the tool list from alpha's server.
    await client.listTools();

    // Start a slow read for alpha, then supersede it with beta before alpha answers.
    mode = "slow-alpha";
    await client.sendRootsListChanged();
    mode = "beta";
    await client.sendRootsListChanged();
    const betaRes = (await client.callTool({ name: "list", arguments: {} })) as {
      content: Array<{ text: string }>;
    };
    assert.strictEqual(JSON.parse(betaRes.content[0]!.text)["project"], "beta");
    // Switching to beta's different server URL invalidates the cached tool list.
    assert.isAtLeast(listChangedCount, 1);

    // Now let the older alpha reply finish: it must not overwrite beta.
    releaseSlowAlpha?.();
    await new Promise((resolve) => setTimeout(resolve, 20));
    const stillBeta = (await client.callTool({ name: "list", arguments: {} })) as {
      content: Array<{ text: string }>;
    };
    assert.strictEqual(JSON.parse(stillBeta.content[0]!.text)["project"], "beta");

    // If a roots refresh fails, calls are refused instead of silently targeting beta.
    mode = "fail";
    await client.sendRootsListChanged();
    const staleRes = (await client.callTool({ name: "list", arguments: {} })) as {
      isError?: boolean;
      content: Array<{ text: string }>;
    };
    assert.isTrue(staleRes.isError);
    assert.strictEqual(JSON.parse(staleRes.content[0]!.text)["code"], "workspace_unavailable");

    // A subsequent retry recovers once roots/list succeeds again.
    mode = "alpha";
    await client.sendRootsListChanged();
    const recovered = (await client.callTool({ name: "list", arguments: {} })) as {
      content: Array<{ text: string }>;
    };
    assert.strictEqual(JSON.parse(recovered.content[0]!.text)["project"], "alpha");
  });

  it("bounds roots wait and server listing together inside listTimeoutMs", async () => {
    const s = await scratchHome();
    const repoA = await s.directory("work", "alpha");
    await s.writeConfig({ url, paths: { [repoA]: { project: "alpha" } } });
    await signIn(s, "good");
    const fake = standIn({ down: true });
    const relay = await makeRelay({
      harness: "antigravity",
      cwd: repoA,
      env: s.env,
      fetchFn: fake.fetchFn,
      listTimeoutMs: 120,
    });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await relay.connect(serverSide);

    const client = new Client(
      { name: "antigravity-client", version: "1.0.0" },
      { capabilities: { roots: { listChanged: true } } },
    );
    client.setRequestHandler(
      ListRootsRequestSchema,
      () => new Promise(() => {}), // never answers
    );
    await client.connect(clientSide);

    const start = Date.now();
    const { tools } = await client.listTools();
    const elapsed = Date.now() - start;
    assert.deepStrictEqual(toolNames(tools), bundledNames);
    assert.isBelow(elapsed, 220);
  });
});
