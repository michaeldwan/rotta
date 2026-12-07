// The relay (`rotta mcp`), in-process over an in-memory MCP transport, against
// a stand-in rotta server behind Cloudflare Access and its authorization
// server, given to the relay as its `fetch`. Every case runs in a scratch
// home (home.ts), so the config file and sign-ins it reads and writes are its
// own. tests/mcp/relay.test.ts runs it as a process against a real server.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  ListRootsRequestSchema,
  ToolListChangedNotificationSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { assert, describe, it } from "@effect/vitest";
import { listTools, promptList, RottaToolkit } from "@rotta/server";
import { Effect, Fiber } from "effect";
import { chmod, mkdir, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { saveSignIn, storedSignIn } from "../src/credentials.ts";
import { identify } from "../src/identify.ts";
import { makeRelay, type RelayOptions, sessionInstructions } from "../src/relay.ts";
import { scratchHome, type ScratchHome } from "./home.ts";
import { withServices } from "./services.ts";

const scratch = Effect.promise(scratchHome);
const promise = <A>(run: () => Promise<A>) => Effect.promise(run);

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

/** Stores a sign-in for `target` (default: the primary stand-in) with `access` expiring in `expiresIn` seconds. */
const signIn = (s: ScratchHome, access: string, expiresIn = 300, target = url) =>
  saveSignIn(
    target,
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
      resource: `${new URL(target).origin}/`,
    },
    s.env,
  );

interface ConnectClientOptions {
  readonly clientName?: string;
  readonly roots?: () => Promise<ReadonlyArray<{ readonly uri: string }>>;
  readonly setup?: (client: Client) => void;
}

/**
 * A relay connected to an MCP client (default: `claude-code`), both closed
 * when the test's scope does.
 */
const connect = (options: RelayOptions, clientOptions: ConnectClientOptions = {}) =>
  Effect.gen(function* () {
    const relay = yield* makeRelay({ harness: "claude-code", ...options });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    yield* promise(() => relay.connect(serverSide));
    const client = new Client(
      { name: clientOptions.clientName ?? "claude-code", version: "test" },
      clientOptions.roots !== undefined ? { capabilities: { roots: { listChanged: true } } } : {},
    );
    if (clientOptions.roots !== undefined) {
      const listRoots = clientOptions.roots;
      client.setRequestHandler(ListRootsRequestSchema, async () => ({ roots: await listRoots() }));
    }
    clientOptions.setup?.(client);
    yield* Effect.acquireRelease(
      promise(() => client.connect(clientSide)),
      () => promise(() => client.close()),
    );
    const call = (
      name: string,
      args: Record<string, unknown> = {},
      meta?: Record<string, unknown>,
    ) =>
      Effect.map(
        promise(() => client.callTool({ name, arguments: args, ...(meta ? { _meta: meta } : {}) })),
        (result) => {
          const { isError, content } = result as {
            isError?: boolean;
            content: Array<{ text: string }>;
          };
          return {
            isError: isError === true,
            body: JSON.parse(content[0]!.text) as Record<string, string>,
          };
        },
      );
    return { client, call, instructions: client.getInstructions() ?? "" };
  });

/** Resolves once `client` is told the tool list changed. */
const toolListChanged = (client: Client) => {
  let changed!: () => void;
  const notified = new Promise<void>((resolve) => (changed = resolve));
  client.setNotificationHandler(ToolListChangedNotificationSchema, () => changed());
  return promise(() => notified);
};

const toolNames = (tools: ReadonlyArray<object>) =>
  tools.map((tool) => (tool as { name: unknown }).name);
const bundledNames = toolNames(listTools(RottaToolkit));

describe("rotta mcp", () => {
  it.live(
    "forwards a call in the session's project with the harness's client, session, host and hooks",
    () =>
      Effect.gen(function* () {
        const s = yield* scratch;
        yield* promise(() =>
          s.writeConfig({
            url,
            hooks: { after_run: "Run the review — then stop" },
            harness: { "claude-code": { hooks: { after_task: "Check\nit" } } },
          }),
        );
        yield* signIn(s, "good");
        const fake = standIn();
        const dir = yield* promise(() => s.directory("work"));
        const { call, client, instructions } = yield* connect({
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
        const result = yield* call("list", { fields: ["id"] }, turn);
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

        assert.deepStrictEqual(toolNames((yield* promise(() => client.listTools())).tools), [
          "from_server",
        ]);
        assert.deepStrictEqual(toolNames((yield* promise(() => client.listPrompts())).prompts), [
          "from_server",
        ]);
        const prompt = yield* promise(() => client.getPrompt({ name: "from_server" }));
        assert.deepStrictEqual(prompt.messages[0]!.content, { type: "text", text: "acme" });
      }).pipe(withServices),
  );

  it.live("sends a call's `project` as its project, and refuses one that can't be a name", () =>
    Effect.gen(function* () {
      const s = yield* scratch;
      yield* promise(() => s.writeConfig({ url }));
      yield* signIn(s, "good");
      const fake = standIn();
      const { call } = yield* connect({
        cwd: yield* promise(() => s.directory("work")),
        env: { ...s.env, ROTTA_PROJECT: "acme" },
        fetchFn: fake.fetchFn,
      });
      const other = yield* call("list", { project: "other" });
      assert.strictEqual(other.body["project"], "other");
      assert.deepStrictEqual(other.body["arguments"], { project: "other" } as never);
      const calls = () => fake.seen.filter((seen) => seen.method === "tools/call").length;
      const before = calls();
      const invalid = yield* call("list", { project: "../x" });
      assert.isTrue(invalid.isError);
      assert.strictEqual(invalid.body["code"], "validation");
      assert.strictEqual(invalid.body["path"], "project");
      assert.strictEqual(calls(), before);
    }).pipe(withServices),
  );

  it.live(
    "without a project, sends none and adds the directory's fix to the server's refusal",
    () =>
      Effect.gen(function* () {
        const s = yield* scratch;
        yield* promise(() => s.writeConfig({ url }));
        yield* signIn(s, "good");
        const fake = standIn({
          refusal: {
            code: "no_project",
            message: "This session names no project.",
            fix: "Pass `project`.",
          },
        });
        const dir = yield* promise(() => s.directory("plain"));
        const { call, instructions } = yield* connect({
          cwd: dir,
          env: s.env,
          fetchFn: fake.fetchFn,
        });
        assert.include(instructions, "From the server.");
        assert.include(instructions, "  project: none. no project:");
        assert.include(instructions, `rotta config set project <name> --path ${dir}`);
        const refused = yield* call("ready");
        assert.isTrue(refused.isError);
        assert.strictEqual(refused.body["code"], "no_project");
        assert.include(refused.body["message"], "This session names no project.");
        assert.include(refused.body["fix"], "Pass `project`.");
        assert.include(refused.body["fix"], `rotta config set project <name> --path ${dir}`);
        assert.isNull(fake.seen.at(-1)!.headers.get("x-rotta-project"));
      }).pipe(withServices),
  );

  it.live("marks a session project the server doesn't have", () =>
    Effect.gen(function* () {
      const s = yield* scratch;
      yield* promise(() => s.writeConfig({ url }));
      yield* signIn(s, "good");
      const { instructions } = yield* connect({
        cwd: yield* promise(() => s.directory("work")),
        env: { ...s.env, ROTTA_PROJECT: "missing" },
        fetchFn: standIn().fetchFn,
      });
      assert.include(
        instructions,
        "  project: missing (from ROTTA_PROJECT), which the server doesn't have",
      );
      assert.include(instructions, "create_project");
    }).pipe(withServices),
  );

  it.live(
    "lists the bundled tools and prompts, and says how to fix each call, when signed out",
    () =>
      Effect.gen(function* () {
        const s = yield* scratch;
        yield* promise(() => s.writeConfig({ url }));
        const fake = standIn();
        const { call, client, instructions } = yield* connect({
          cwd: yield* promise(() => s.directory("work")),
          env: { ...s.env, ROTTA_PROJECT: "acme" },
          fetchFn: fake.fetchFn,
        });
        assert.include(instructions, "  project: acme (from ROTTA_PROJECT)");
        assert.include(instructions, `rotta login ${server}`);
        assert.deepStrictEqual(
          toolNames((yield* promise(() => client.listTools())).tools),
          bundledNames,
        );
        assert.deepStrictEqual(
          toolNames((yield* promise(() => client.listPrompts())).prompts),
          toolNames(promptList),
        );
        const refused = yield* call("list");
        assert.strictEqual(refused.body["code"], "not_signed_in");
        assert.include(refused.body["fix"], `rotta login ${server}`);
        assert.lengthOf(fake.seen, 0);
        // A sign-in made while the session runs applies to its next call.
        yield* signIn(s, "good");
        // `prime`, which has no output schema for the client to hold the stand-in's answer to.
        assert.strictEqual((yield* call("prime")).body["project"], "acme");
        const failed = yield* promise(() =>
          client.getPrompt({ name: "triage" }).catch((error: Error) => error),
        );
        assert.notInstanceOf(failed, Error);
      }).pipe(withServices),
  );

  it.live("refreshes a token Access refuses, once, and stores the rotated sign-in", () =>
    Effect.gen(function* () {
      const s = yield* scratch;
      yield* promise(() => s.writeConfig({ url }));
      yield* signIn(s, "revoked");
      const fake = standIn({ tokens: [] });
      const { call } = yield* connect({
        cwd: yield* promise(() => s.directory("work")),
        env: { ...s.env, ROTTA_PROJECT: "acme" },
        fetchFn: fake.fetchFn,
      });
      // initialize's discovery refreshed it already.
      assert.deepStrictEqual(fake.refreshes, ["r0"]);
      assert.isFalse((yield* call("list")).isError);
      assert.strictEqual(fake.seen.at(-1)!.headers.get("authorization"), "Bearer fresh");
      const stored = (yield* storedSignIn(url, s.env))!;
      assert.strictEqual(stored.access_token, "fresh");
      assert.strictEqual(stored.refresh_token, "r1");
    }).pipe(withServices),
  );

  it.live("names rotta login when Access refuses the refreshed token too", () =>
    Effect.gen(function* () {
      const s = yield* scratch;
      yield* promise(() => s.writeConfig({ url }));
      yield* signIn(s, "revoked");
      const fake = standIn({ tokens: [], acceptRefreshed: false });
      const { call, client } = yield* connect({
        cwd: yield* promise(() => s.directory("work")),
        env: { ...s.env, ROTTA_PROJECT: "acme" },
        fetchFn: fake.fetchFn,
      });
      const refused = yield* call("list");
      assert.strictEqual(refused.body["code"], "not_signed_in");
      assert.include(refused.body["message"], `the sign-in to ${server}`);
      assert.include(refused.body["fix"], `rotta login ${server}`);
      assert.deepStrictEqual(
        toolNames((yield* promise(() => client.listTools())).tools),
        bundledNames,
      );
      const failed = yield* promise(() =>
        client.getPrompt({ name: "triage" }).catch((error: Error) => error),
      );
      assert.instanceOf(failed, Error);
      assert.include((failed as Error).message, `rotta login ${server}`);
    }).pipe(withServices),
  );

  it.live("lists the bundled tools, and says the server is unreachable, when it is", () =>
    Effect.gen(function* () {
      const s = yield* scratch;
      yield* promise(() => s.writeConfig({ url }));
      yield* signIn(s, "good");
      const { call, client, instructions } = yield* connect({
        cwd: yield* promise(() => s.directory("work")),
        env: { ...s.env, ROTTA_PROJECT: "acme" },
        fetchFn: standIn({ down: true }).fetchFn,
      });
      assert.include(instructions, "couldn't be asked for its instructions");
      assert.include(instructions, "ECONNREFUSED");
      assert.deepStrictEqual(
        toolNames((yield* promise(() => client.listTools())).tools),
        bundledNames,
      );
      const refused = yield* call("list");
      assert.strictEqual(refused.body["code"], "server_unreachable");
      assert.include(refused.body["message"], "ECONNREFUSED");
      assert.include(refused.body["fix"], "rotta identify");
    }).pipe(withServices),
  );

  it.live(
    "has the client list the server's tools once it answers after the bundled ones were listed",
    () =>
      Effect.gen(function* () {
        const s = yield* scratch;
        yield* promise(() => s.writeConfig({ url }));
        yield* signIn(s, "good");
        const down = standIn({ down: true }).fetchFn;
        const live = standIn().fetchFn;
        let up = false;
        const { client } = yield* connect({
          cwd: yield* promise(() => s.directory("work")),
          env: { ...s.env, ROTTA_PROJECT: "acme" },
          fetchFn: ((input, init) => (up ? live : down)(input, init)) as typeof fetch,
          probeMs: 20,
        });
        const notified = toolListChanged(client);
        assert.deepStrictEqual(
          toolNames((yield* promise(() => client.listTools())).tools),
          bundledNames,
        );
        up = true;
        yield* notified;
        assert.deepStrictEqual(toolNames((yield* promise(() => client.listTools())).tools), [
          "from_server",
        ]);
      }).pipe(withServices),
  );

  it.live(
    "has the client list again when calls reach another server than the lists came from",
    () =>
      Effect.gen(function* () {
        const s = yield* scratch;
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
        const { client, call } = yield* connect({
          cwd: yield* promise(() => s.directory("work")),
          env,
          fetchFn,
        });
        const notified = toolListChanged(client);
        assert.deepStrictEqual(toolNames((yield* promise(() => client.listTools())).tools), [
          "tool_1001",
        ]);
        env.ROTTA_MCP_URL = "http://127.0.0.1:1002/mcp";
        yield* call("tool_1001");
        yield* notified;
        assert.deepStrictEqual(toolNames((yield* promise(() => client.listTools())).tools), [
          "tool_1002",
        ]);
      }).pipe(withServices),
  );

  it.live(
    "tracks the tool and prompt lists apart, and counts an error answer as reaching a server",
    () =>
      Effect.gen(function* () {
        const s = yield* scratch;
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
        const env = {
          ...s.env,
          ROTTA_PROJECT: "acme",
          ROTTA_MCP_URL: "http://127.0.0.1:1001/mcp",
        };
        const { client, call } = yield* connect({
          cwd: yield* promise(() => s.directory("work")),
          env,
          fetchFn,
        });
        let notified = 0;
        client.setNotificationHandler(
          ToolListChangedNotificationSchema,
          () => void (notified += 1),
        );
        // Tools listed while the server is down; prompts once it's back.
        assert.deepStrictEqual(
          toolNames((yield* promise(() => client.listTools())).tools),
          bundledNames,
        );
        up = true;
        yield* promise(() => client.listPrompts());
        // The client checks this result against the bundled schema and may reject it; the relay
        // has it list the tools again either way.
        yield* Effect.exit(call("list"));
        yield* Effect.sleep("20 millis");
        assert.strictEqual(notified, 1);
        assert.deepStrictEqual(toolNames((yield* promise(() => client.listTools())).tools), [
          "tool_1001",
        ]);
        // Another server that refuses the old tool still shows where calls go.
        env.ROTTA_MCP_URL = "http://127.0.0.1:1002/mcp";
        unknownTool = true;
        yield* Effect.exit(call("tool_1001"));
        yield* Effect.sleep("20 millis");
        assert.strictEqual(notified, 2);
      }).pipe(withServices),
  );

  it.live("lists the bundled tools when the server doesn't answer in time", () =>
    Effect.gen(function* () {
      const s = yield* scratch;
      yield* promise(() => s.writeConfig({ url }));
      const { client } = yield* connect({
        cwd: yield* promise(() => s.directory("work")),
        env: { ...s.env, ROTTA_PROJECT: "acme" },
        fetchFn: (() => new Promise<Response>(() => {})) as typeof fetch,
        discoverTimeoutMs: 50,
        listTimeoutMs: 50,
      });
      assert.deepStrictEqual(
        toolNames((yield* promise(() => client.listTools())).tools),
        bundledNames,
      );
    }).pipe(withServices),
  );

  it.live(
    "starts with the bundled tools when the server's instructions aren't an object or are slow",
    () =>
      Effect.gen(function* () {
        const s = yield* scratch;
        yield* promise(() => s.writeConfig({ url }));
        yield* signIn(s, "good");
        const nullResult = (async (_input: string | URL | Request, init?: RequestInit) => {
          const body = JSON.parse(String(init?.body)) as { id: number };
          return Response.json({ jsonrpc: "2.0", id: body.id, result: null });
        }) as typeof fetch;
        const odd = yield* connect({
          cwd: yield* promise(() => s.directory("work")),
          env: { ...s.env, ROTTA_PROJECT: "acme" },
          fetchFn: nullResult,
        });
        assert.include(odd.instructions, "couldn't be asked for its instructions");
        assert.deepStrictEqual(
          toolNames((yield* promise(() => odd.client.listTools())).tools),
          bundledNames,
        );

        const slow = yield* connect({
          cwd: yield* promise(() => s.directory("work")),
          env: { ...s.env, ROTTA_PROJECT: "acme" },
          fetchFn: (() => new Promise<Response>(() => {})) as typeof fetch,
          discoverTimeoutMs: 50,
        });
        assert.include(slow.instructions, "didn't send its instructions within 0.05 seconds");
      }).pipe(withServices),
  );

  it.live("says to check the URL when it answers with something other than MCP", () =>
    Effect.gen(function* () {
      const s = yield* scratch;
      yield* promise(() => s.writeConfig({ url }));
      yield* signIn(s, "good");
      // A server's dashboard API answering at the wrong path, with an `error` that isn't JSON-RPC's.
      const notMcp: typeof fetch = async () =>
        new Response(JSON.stringify({ error: "no project", code: "not_found" }), {
          status: 404,
          headers: { "content-type": "application/json" },
        });
      const { call } = yield* connect({
        cwd: yield* promise(() => s.directory("work")),
        env: { ...s.env, ROTTA_PROJECT: "acme" },
        fetchFn: notMcp,
      });
      const refused = yield* call("list");
      assert.strictEqual(refused.body["code"], "server_error");
      assert.include(refused.body["message"], "HTTP 404");
      assert.notInclude(refused.body["message"], "undefined");
      assert.include(refused.body["fix"], "/mcp");
    }).pipe(withServices),
  );

  it.live("says how to set a server URL, and takes one set while the session runs", () =>
    Effect.gen(function* () {
      const s = yield* scratch;
      yield* signIn(s, "good");
      const fake = standIn();
      const { call, client, instructions } = yield* connect({
        cwd: yield* promise(() => s.directory("work")),
        env: { ...s.env, ROTTA_PROJECT: "acme" },
        fetchFn: fake.fetchFn,
      });
      assert.include(instructions, "  server: none. no server URL");
      assert.include(instructions, "rotta config set url");
      assert.deepStrictEqual(
        toolNames((yield* promise(() => client.listTools())).tools),
        bundledNames,
      );
      const refused = yield* call("list");
      assert.strictEqual(refused.body["code"], "no_server_url");
      assert.include(refused.body["fix"], "rotta config set url");
      yield* promise(() => s.writeConfig({ url }));
      assert.strictEqual((yield* call("prime")).body["project"], "acme");
    }).pipe(withServices),
  );

  it.live("refuses calls naming the config file's error when the file is invalid", () =>
    Effect.gen(function* () {
      const s = yield* scratch;
      yield* promise(() => s.writeConfig("{ not json"));
      const { call, instructions } = yield* connect({
        cwd: yield* promise(() => s.directory("work")),
        env: { ...s.env, ROTTA_PROJECT: "acme" },
        fetchFn: standIn().fetchFn,
      });
      assert.include(instructions, s.configFile);
      const refused = yield* call("list");
      assert.isTrue(refused.isError);
      assert.strictEqual(refused.body["code"], "invalid_config");
      assert.include(refused.body["message"], s.configFile);
      assert.include(refused.body["message"], "isn't JSON");
      assert.include(refused.body["fix"], "correct");
    }).pipe(withServices),
  );

  it.live("records pi's session and model from the variables its extension sets", () =>
    Effect.gen(function* () {
      const s = yield* scratch;
      yield* promise(() => s.writeConfig({ url }));
      yield* signIn(s, "good");
      const fake = standIn();
      const { call } = yield* connect({
        harness: "pi",
        cwd: yield* promise(() => s.directory("work")),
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
      yield* call("list");
      const request = fake.seen.at(-1)!;
      assert.strictEqual(request.headers.get("x-rotta-session"), "pi-session");
      assert.strictEqual(request.headers.get("x-rotta-model"), "anthropic/claude-x");
    }).pipe(withServices),
  );

  it.live("answers other requests while git runs to resolve a call's project", () =>
    Effect.gen(function* () {
      const s = yield* scratch;
      const dir = yield* promise(() =>
        s.repository("work", { origin: "git@example.com:team/from-origin.git" }),
      );
      // A `git` first on PATH that, while `hold` exists, says it started and waits.
      const bin = yield* promise(() => s.directory("bin"));
      const started = join(s.home, "started");
      const hold = join(s.home, "hold");
      yield* promise(() =>
        writeFile(
          join(bin, "git"),
          `#!/bin/sh\nif [ -e '${hold}' ]; then\n  : > '${started}'\n  while [ -e '${hold}' ]; do sleep 0.02; done\nfi\nPATH='${s.env["PATH"]}' exec git "$@"\n`,
        ),
      );
      yield* promise(() => chmod(join(bin, "git"), 0o755));
      const exists = (file: string) =>
        promise(() =>
          stat(file).then(
            () => true,
            () => false,
          ),
        );
      const { client, call } = yield* connect({
        cwd: dir,
        env: {
          ...s.env,
          PATH: `${bin}:${s.env["PATH"]}`,
          ROTTA_MCP_URL: "http://127.0.0.1:1001/mcp",
        },
        fetchFn: (async (_input: string | URL | Request, init?: RequestInit) => {
          const body = JSON.parse(String(init?.body)) as { id: number; method: string };
          const project = new Headers(init?.headers).get("x-rotta-project");
          const result =
            body.method === "server/discover"
              ? { instructions: "From the server." }
              : { content: [{ type: "text", text: JSON.stringify({ project }) }] };
          return Response.json({ jsonrpc: "2.0", id: body.id, result });
        }) as typeof fetch,
      });

      yield* promise(() => mkdir(hold));
      const calling = yield* Effect.forkScoped(call("prime"));
      while (!(yield* exists(started))) yield* Effect.sleep("10 millis");
      // The call is waiting on git, and a ping is answered meanwhile.
      yield* promise(() => client.ping());
      assert.isUndefined(calling.pollUnsafe());
      yield* promise(() => rm(hold, { recursive: true }));
      const answered = yield* Fiber.join(calling);
      assert.strictEqual(answered.body["project"], "from-origin");
    }).pipe(withServices),
  );

  it.live(
    "resolves Antigravity's active root unambiguously across sorted roots, and keeps non-Antigravity clients on cwd",
    () =>
      Effect.gen(function* () {
        const s = yield* scratch;
        const startup = yield* promise(() => s.directory("startup"));
        const repoA = yield* promise(() => s.directory("work", "alpha"));
        const repoB = yield* promise(() => s.directory("work", "beta"));
        const sortedEarly = yield* promise(() => s.directory("00-early"));
        const unconfigured = yield* promise(() => s.directory("work", "plain"));
        yield* promise(() =>
          s.writeConfig({
            url,
            paths: {
              [repoA]: { project: "alpha" },
              [repoB]: { project: "beta" },
              [sortedEarly]: { project: "early" },
            },
          }),
        );
        yield* signIn(s, "good");
        const fake = standIn();

        let currentRoots = [startup];
        const { client, call, instructions } = yield* connect(
          { harness: "antigravity", cwd: startup, env: s.env, fetchFn: fake.fetchFn },
          {
            clientName: "antigravity-client",
            roots: async () => currentRoots.map((dir) => ({ uri: pathToFileURL(dir).href })),
          },
        );
        assert.include(instructions, "active workspace root");
        // Wait for the initial single-root startup read to settle before opening repoA.
        assert.isNull((yield* call("list")).body["project"]);

        currentRoots = [startup, repoA];
        yield* promise(() => client.sendRootsListChanged());
        assert.strictEqual((yield* call("list")).body["project"], "alpha");

        currentRoots = [startup, repoA, repoB];
        yield* promise(() => client.sendRootsListChanged());
        assert.strictEqual((yield* call("list")).body["project"], "beta");

        // Real agy acp returns roots sorted lexicographically: adding a root
        // that sorts BEFORE the startup directory still selects the newly added
        // root, and duplicate notifications keep it active.
        currentRoots = [sortedEarly, startup, repoA, repoB];
        yield* promise(() => client.sendRootsListChanged());
        assert.strictEqual((yield* call("list")).body["project"], "early");

        yield* promise(() => client.sendRootsListChanged());
        assert.strictEqual((yield* call("list")).body["project"], "early");

        // An unconfigured active workspace must not inherit an earlier workspace's project.
        currentRoots = [sortedEarly, startup, repoA, repoB, unconfigured];
        yield* promise(() => client.sendRootsListChanged());
        assert.isNull((yield* call("list")).body["project"]);

        // Non-Antigravity clients advertising roots keep their launch directory.
        const other = yield* connect(
          { harness: "claude-code", cwd: repoA, env: s.env, fetchFn: fake.fetchFn },
          {
            clientName: "claude-code",
            roots: async () => [repoA, repoB].map((dir) => ({ uri: pathToFileURL(dir).href })),
          },
        );
        assert.strictEqual((yield* other.call("list")).body["project"], "alpha");
      }).pipe(withServices),
  );

  it.live(
    "ignores out-of-order roots replies, invalidates lists on server switch, and refuses stale workspaces",
    () =>
      Effect.gen(function* () {
        const s = yield* scratch;
        const repoA = yield* promise(() => s.directory("work", "alpha"));
        const repoB = yield* promise(() => s.directory("work", "beta"));
        const secondUrl = "https://other.test/mcp";
        yield* promise(() =>
          s.writeConfig({
            url,
            paths: {
              [repoA]: { project: "alpha" },
              [repoB]: { project: "beta", url: secondUrl },
            },
          }),
        );
        yield* signIn(s, "good");
        yield* signIn(s, "good", 300, secondUrl);
        const fake = standIn();

        let mode: "alpha" | "slow-alpha" | "beta" | "fail" = "alpha";
        let releaseSlowAlpha: (() => void) | undefined;
        let notified!: Effect.Effect<void>;
        const { client, call } = yield* connect(
          {
            harness: "antigravity",
            cwd: repoA,
            env: s.env,
            fetchFn: fake.fetchFn,
            listTimeoutMs: 150,
          },
          {
            clientName: "antigravity-client",
            roots: async () => {
              if (mode === "fail") throw new Error("roots unavailable");
              if (mode === "slow-alpha") {
                await new Promise<void>((resolve) => {
                  releaseSlowAlpha = resolve;
                });
                return [{ uri: pathToFileURL(repoA).href }];
              }
              return [{ uri: pathToFileURL(mode === "beta" ? repoB : repoA).href }];
            },
            setup: (c) => {
              notified = toolListChanged(c);
            },
          },
        );

        yield* promise(() => client.listTools());

        // A request already awaiting refresh A wakes up and finishes with refresh B when B supersedes A.
        mode = "slow-alpha";
        yield* promise(() => client.sendRootsListChanged());
        const inFlightCall = yield* Effect.forkChild(call("list"));
        yield* Effect.sleep("20 millis");
        mode = "beta";
        yield* promise(() => client.sendRootsListChanged());
        assert.strictEqual((yield* Fiber.join(inFlightCall)).body["project"], "beta");
        yield* notified;

        releaseSlowAlpha?.();
        yield* Effect.sleep("20 millis");
        assert.strictEqual((yield* call("list")).body["project"], "beta");

        mode = "fail";
        yield* promise(() => client.sendRootsListChanged());
        const staleRes = yield* call("list");
        assert.isTrue(staleRes.isError);
        assert.strictEqual(staleRes.body["code"], "workspace_unavailable");

        mode = "alpha";
        yield* promise(() => client.sendRootsListChanged());
        assert.strictEqual((yield* call("list")).body["project"], "alpha");
      }).pipe(withServices),
  );

  it.live(
    "refuses ambiguous, empty, missing, or deleted active roots and recovers once a missing root appears",
    () =>
      Effect.gen(function* () {
        const s = yield* scratch;
        const repoA = yield* promise(() => s.directory("work", "alpha"));
        const repoB = yield* promise(() => s.directory("work", "beta"));
        const transientDir = join(s.home, "transient-workspace");
        yield* promise(() =>
          s.writeConfig({
            url,
            paths: {
              [repoA]: { project: "alpha" },
              [repoB]: { project: "beta" },
              [transientDir]: { project: "transient" },
            },
          }),
        );
        yield* signIn(s, "good");
        const fake = standIn();

        // Ambiguous multi-root startup refuses instead of guessing by URI sort order.
        let advertised: Array<{ uri: string }> = [
          { uri: pathToFileURL(repoA).href },
          { uri: pathToFileURL(repoB).href },
        ];
        const { client, call } = yield* connect(
          { harness: "antigravity", cwd: repoA, env: s.env, fetchFn: fake.fetchFn },
          { clientName: "antigravity-client", roots: async () => advertised },
        );
        const ambiguousStartup = yield* call("list");
        assert.isTrue(ambiguousStartup.isError);
        assert.strictEqual(ambiguousStartup.body["code"], "workspace_unavailable");

        // Adding a non-local or empty root refuses without routing to an earlier root.
        for (const nextRoots of [
          [{ uri: pathToFileURL(repoA).href }, { uri: "https://remote.example/workspace" }],
          [],
        ]) {
          advertised = nextRoots;
          yield* promise(() => client.sendRootsListChanged());
          const res = yield* call("list");
          assert.isTrue(res.isError);
          assert.strictEqual(res.body["code"], "workspace_unavailable");
        }

        // Single valid root works; adding a temporarily missing root refuses, then
        // recovers on retry without changing the root list once the directory exists.
        advertised = [{ uri: pathToFileURL(repoA).href }];
        yield* promise(() => client.sendRootsListChanged());
        assert.strictEqual((yield* call("list")).body["project"], "alpha");

        advertised = [
          { uri: pathToFileURL(repoA).href },
          { uri: pathToFileURL(transientDir).href },
        ];
        yield* promise(() => client.sendRootsListChanged());
        const missingRes = yield* call("list");
        assert.isTrue(missingRes.isError);
        assert.strictEqual(missingRes.body["code"], "workspace_unavailable");

        yield* promise(() => mkdir(transientDir, { recursive: true }));
        // The previous stale refusal triggered a background retry; wait briefly or retry.
        yield* promise(() => client.sendRootsListChanged());
        assert.strictEqual((yield* call("list")).body["project"], "transient");

        // Deleting the active directory without a roots notification is caught on the next call.
        yield* promise(() => rm(transientDir, { recursive: true }));
        const deletedRes = yield* call("list");
        assert.isTrue(deletedRes.isError);
        assert.strictEqual(deletedRes.body["code"], "workspace_unavailable");
      }).pipe(withServices),
  );

  it.live("rechecks workspace generation after async sign-in before dispatching a call", () =>
    Effect.gen(function* () {
      const s = yield* scratch;
      const repoA = yield* promise(() => s.directory("work", "alpha"));
      const repoB = yield* promise(() => s.directory("work", "beta"));
      const urlB = "https://other.test/mcp";
      yield* promise(() =>
        s.writeConfig({
          url,
          paths: {
            [repoA]: { project: "alpha" },
            [repoB]: { project: "beta", url: urlB },
          },
        }),
      );
      yield* signIn(s, "good", 300, url);
      yield* signIn(s, "good", 300, urlB);

      let blockRefresh = false;
      let refreshStarted: (() => void) | undefined;
      const refreshReady = new Promise<void>((resolve) => {
        refreshStarted = resolve;
      });
      let releaseRefresh: (() => void) | undefined;
      const calledUrls: Array<string> = [];
      const fake = standIn();
      const fetchFn: typeof fetch = async (input, init) => {
        const requestUrl = input instanceof Request ? input.url : String(input);
        if (requestUrl === `${issuer}/token` && blockRefresh) {
          refreshStarted?.();
          await new Promise<void>((resolve) => {
            releaseRefresh = resolve;
          });
          return Response.json({
            access_token: "fresh-a",
            token_type: "Bearer",
            expires_in: 300,
            refresh_token: "r1",
          });
        }
        const body = JSON.parse(String(init?.body ?? "{}")) as { method?: string };
        if (body.method === "tools/call") calledUrls.push(requestUrl);
        return fake.fetchFn(input, init);
      };

      let currentDir = repoA;
      const { client, call } = yield* connect(
        { harness: "antigravity", cwd: repoA, env: s.env, fetchFn },
        {
          clientName: "antigravity-client",
          roots: async () => [{ uri: pathToFileURL(currentDir).href }],
        },
      );

      // Expire server A's token after startup so the refresh happens during tools/call.
      yield* signIn(s, "stale", -10, url);
      blockRefresh = true;
      const calling = yield* Effect.forkChild(call("list"));
      yield* promise(() => refreshReady);
      currentDir = repoB;
      yield* promise(() => client.sendRootsListChanged());
      yield* Effect.sleep("20 millis");
      releaseRefresh?.();

      assert.strictEqual((yield* Fiber.join(calling)).body["project"], "beta");
      assert.deepStrictEqual(calledUrls, [urlB]);
    }).pipe(withServices),
  );

  it.live("invalidates cached lists when switching to a workspace with no server URL", () =>
    Effect.gen(function* () {
      const s = yield* scratch;
      const repoA = yield* promise(() => s.directory("work", "alpha"));
      const noServer = yield* promise(() => s.directory("work", "unconfigured"));
      yield* promise(() => s.writeConfig({ paths: { [repoA]: { project: "alpha", url } } }));
      yield* signIn(s, "good");
      const fake = standIn();

      let currentDir = repoA;
      let notified!: Effect.Effect<void>;
      const { client } = yield* connect(
        { harness: "antigravity", cwd: repoA, env: s.env, fetchFn: fake.fetchFn },
        {
          clientName: "antigravity-client",
          roots: async () => [{ uri: pathToFileURL(currentDir).href }],
          setup: (c) => {
            notified = toolListChanged(c);
          },
        },
      );

      yield* promise(() => client.listTools());
      currentDir = noServer;
      yield* promise(() => client.sendRootsListChanged());
      yield* notified;
      const { tools } = yield* promise(() => client.listTools());
      assert.deepStrictEqual(toolNames(tools), bundledNames);
    }).pipe(withServices),
  );

  it.live(
    "uses dynamic workspace instructions when Antigravity is auto-detected from processes",
    () =>
      Effect.gen(function* () {
        const s = yield* scratch;
        const startup = yield* promise(() => s.directory("empty"));
        yield* promise(() => s.writeConfig({ url }));
        yield* signIn(s, "good");
        const fake = standIn();
        const { instructions } = yield* connect(
          {
            harness: undefined,
            cwd: startup,
            env: s.env,
            fetchFn: fake.fetchFn,
            processes: () => [
              { pid: process.pid, ppid: 100, command: "node", args: "node rotta mcp" },
              { pid: 100, ppid: 1, command: "antigravity-acp", args: "antigravity-acp" },
            ],
          },
          { clientName: "antigravity-client" },
        );
        assert.include(instructions, "active workspace root");
      }).pipe(withServices),
  );

  it.live("wakes a pending tool list on an unresponsive server when switching workspaces", () =>
    Effect.gen(function* () {
      const s = yield* scratch;
      const repoA = yield* promise(() => s.directory("work", "alpha"));
      const repoB = yield* promise(() => s.directory("work", "beta"));
      const urlB = "https://other.test/mcp";
      yield* promise(() =>
        s.writeConfig({
          url,
          paths: {
            [repoA]: { project: "alpha" },
            [repoB]: { project: "beta", url: urlB },
          },
        }),
      );
      yield* signIn(s, "good");
      yield* signIn(s, "good", 300, urlB);

      let listAStarted: (() => void) | undefined;
      const listAReady = new Promise<void>((resolve) => {
        listAStarted = resolve;
      });
      const fake = standIn();
      const fetchFn: typeof fetch = async (input, init) => {
        const requestUrl = input instanceof Request ? input.url : String(input);
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          id?: unknown;
          method?: string;
        };
        if (body.method === "tools/list") {
          if (requestUrl === url) {
            listAStarted?.();
            // Server A never answers; switching to B must wake the wait without waiting out listTimeoutMs.
            await new Promise(() => {});
          }
          return Response.json({
            jsonrpc: "2.0",
            id: body.id,
            result: { tools: [{ name: "tool_from_server_b", inputSchema: { type: "object" } }] },
          });
        }
        return fake.fetchFn(input, init);
      };

      let currentDir = repoA;
      const { client } = yield* connect(
        { harness: "antigravity", cwd: repoA, env: s.env, fetchFn, listTimeoutMs: 2_000 },
        {
          clientName: "antigravity-client",
          roots: async () => [{ uri: pathToFileURL(currentDir).href }],
        },
      );

      const start = Date.now();
      const listPromise = client.listTools();
      yield* promise(() => listAReady);
      currentDir = repoB;
      yield* promise(() => client.sendRootsListChanged());

      const { tools } = yield* promise(() => listPromise);
      assert.deepStrictEqual(toolNames(tools), ["tool_from_server_b"]);
      assert.isBelow(Date.now() - start, 1_500);
    }).pipe(withServices),
  );

  it.live(
    "qualifies startup server and startup errors as provisional in Antigravity instructions",
    () =>
      Effect.gen(function* () {
        const s = yield* scratch;
        const startup = yield* promise(() => s.directory("empty"));
        const noUrl = yield* identify({ cwd: startup, env: s.env, harness: "antigravity" });
        const missingText = sessionInstructions(
          noUrl,
          { ok: false, refused: { code: "no_server_url", message: "no url" } },
          { dynamicWorkspace: true },
        );
        assert.include(missingText, "server: none at startup");
        assert.include(missingText, "active workspace root");

        yield* promise(() => s.writeConfig({ url }));
        const withUrl = yield* identify({ cwd: startup, env: s.env, harness: "antigravity" });
        const offlineText = sessionInstructions(
          withUrl,
          {
            ok: false,
            refused: {
              code: "server_unreachable",
              message: "connection refused",
              fix: "start the server",
            },
          },
          { dynamicWorkspace: true },
        );
        assert.include(
          offlineText,
          `server: ${url} (at startup; calls follow the active workspace root)`,
        );
        assert.include(offlineText, "startup problem: connection refused");
        assert.include(
          offlineText,
          "fix (if the active workspace uses this server): start the server",
        );
      }).pipe(withServices),
  );

  it.live("bounds roots wait and server listing together inside listTimeoutMs", () =>
    Effect.gen(function* () {
      const s = yield* scratch;
      const repoA = yield* promise(() => s.directory("work", "alpha"));
      yield* promise(() => s.writeConfig({ url, paths: { [repoA]: { project: "alpha" } } }));
      yield* signIn(s, "good");
      const fake = standIn();
      let rootsCalled = false;
      let upstreamCalled = false;
      const fetchFn: typeof fetch = async (input, init) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          id?: unknown;
          method?: string;
        };
        if (body.method === "tools/list") {
          upstreamCalled = true;
          // Shorter than listTimeoutMs (400ms) on its own, but longer than the
          // remaining budget after roots/list consumes 150ms.
          await new Promise((resolve) => setTimeout(resolve, 320));
          return Response.json({
            jsonrpc: "2.0",
            id: body.id,
            result: { tools: [{ name: "server_only", inputSchema: { type: "object" } }] },
          });
        }
        return fake.fetchFn(input, init);
      };
      const { client } = yield* connect(
        { harness: "antigravity", cwd: repoA, env: s.env, fetchFn, listTimeoutMs: 400 },
        {
          clientName: "antigravity-client",
          roots: async () => {
            rootsCalled = true;
            await new Promise((resolve) => setTimeout(resolve, 150));
            return [{ uri: pathToFileURL(repoA).href }];
          },
        },
      );

      const start = Date.now();
      const { tools } = yield* promise(() => client.listTools());
      const elapsed = Date.now() - start;
      assert.isTrue(rootsCalled);
      assert.isTrue(upstreamCalled);
      assert.deepStrictEqual(toolNames(tools), bundledNames);
      assert.isBelow(elapsed, 1500);
    }).pipe(withServices),
  );
});
