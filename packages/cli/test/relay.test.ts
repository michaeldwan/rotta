// The relay (`rotta mcp`), in-process over an in-memory MCP transport, against
// a stand-in rotta server behind Cloudflare Access and its authorization
// server, given to the relay as its `fetch`. Every case runs in a scratch
// home (home.ts), so the config file and sign-ins it reads and writes are its
// own. tests/mcp/relay.test.ts runs it as a process against a real server.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ToolListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import { assert, describe, it } from "@effect/vitest";
import { listTools, promptList, RottaToolkit } from "@rotta/server";
import { Effect, Fiber } from "effect";
import { chmod, mkdir, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { saveSignIn, storedSignIn } from "../src/credentials.ts";
import { makeRelay, type RelayOptions } from "../src/relay.ts";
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

/**
 * A relay connected to an MCP client named `claude-code`, both closed when
 * the test's scope does.
 */
const connect = (options: RelayOptions) =>
  Effect.gen(function* () {
    const relay = yield* makeRelay({ harness: "claude-code", ...options });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    yield* promise(() => relay.connect(serverSide));
    const client = new Client({ name: "claude-code", version: "test" });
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
});
