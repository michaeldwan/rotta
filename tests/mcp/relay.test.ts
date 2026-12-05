// `rotta mcp`, the relay a harness starts over stdio, run from source against
// a Worker. A stand-in proxy in front of the Worker plays a stopped server
// and Cloudflare Access refusing a request that isn't signed in. In each
// case the relay lists every tool, and each call either works or names its
// cause and fix.
import { spawn } from "node:child_process";
import { mkdtemp, mkdir, realpath, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { createClient } from "./client.js";
import { inheritedEnv } from "./hosted.js";
import { startServer, testOwner, type TestServer } from "./launcher.js";

const source = fileURLToPath(new URL("../../packages/cli/src/main.ts", import.meta.url));

let server: TestServer;
let home: string;
let serverTools: unknown[];
beforeAll(async () => {
  server = await startServer({ project: "things", otherProjects: ["elsewhere"] });
  home = await realpath(await mkdtemp(join(tmpdir(), "rotta-relay-")));
  await mkdir(join(home, ".config", "rotta"), { recursive: true });
  await mkdir(join(home, "plain"));
  serverTools = (
    await createClient(server.url, undefined).request<{ tools: unknown[] }>("tools/list")
  ).tools;
});
afterAll(async () => {
  await server?.stop();
  if (home) await rm(home, { recursive: true, force: true });
});

const writeConfig = (config: unknown) =>
  writeFile(join(home, ".config", "rotta", "config.json"), JSON.stringify(config));

/**
 * A proxy on loopback in front of the Worker. `access` redirects a request
 * without an `authorization` header to a login page, as Cloudflare Access
 * does; `stop` closes the port and `start` opens the same one again.
 */
async function proxy() {
  let mode: "pass" | "access" = "pass";
  const http: Server = createServer((request, response) => {
    void (async () => {
      if (mode === "access" && request.headers.authorization === undefined) {
        response
          .writeHead(302, { location: "https://team.cloudflareaccess.com/cdn-cgi/access/login" })
          .end();
        return;
      }
      let body = "";
      for await (const chunk of request) body += chunk.toString();
      const headers = Object.fromEntries(
        Object.entries(request.headers).filter(
          (entry): entry is [string, string] => typeof entry[1] === "string" && entry[0] !== "host",
        ),
      );
      const upstream = await fetch(server.url, { method: "POST", headers, body });
      response
        .writeHead(upstream.status, {
          "content-type": upstream.headers.get("content-type") ?? "application/json",
        })
        .end(await upstream.text());
    })();
  });
  const listen = (port: number) =>
    new Promise<void>((resolve) => http.listen(port, "127.0.0.1", resolve));
  await listen(0);
  const address = http.address();
  if (address === null || typeof address === "string") throw new Error("no proxy address");
  const stop = () =>
    new Promise<void>((resolve) => {
      http.close(() => resolve());
      http.closeAllConnections();
    });
  return {
    url: `http://127.0.0.1:${address.port}/mcp`,
    setMode: (next: typeof mode) => {
      mode = next;
    },
    start: () => listen(address.port),
    stop,
  };
}

interface CallResult {
  isError: boolean;
  text: string;
  // oxlint-disable-next-line typescript/no-explicit-any
  body: any;
}

/** A relay over stdio in `cwd`, registered for Claude Code, with a JSON-RPC client. */
function relay(cwd: string, env: Record<string, string> = {}) {
  const child = spawn(process.execPath, [source, "mcp", "--harness", "claude-code"], {
    cwd,
    env: {
      ...inheritedEnv(),
      HOME: home,
      XDG_CONFIG_HOME: join(home, ".config"),
      XDG_DATA_HOME: join(home, ".local", "share"),
      XDG_CACHE_HOME: join(home, ".cache"),
      GIT_CONFIG_GLOBAL: join(home, "gitconfig"),
      GIT_CONFIG_NOSYSTEM: "1",
      CLAUDE_CODE_SESSION_ID: "relay-session",
      ROTTA_HOST: "relay-host",
      ...env,
    },
  });
  let stderr = "";
  child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
  const pending = new Map<
    number,
    { resolve: (message: Record<string, unknown>) => void; reject: (error: Error) => void }
  >();
  createInterface({ input: child.stdout }).on("line", (line) => {
    const message = JSON.parse(line) as { id?: number };
    if (message.id !== undefined) pending.get(message.id)?.resolve(message);
  });
  child.once("exit", () => {
    for (const { reject } of pending.values()) reject(new Error(`rotta mcp exited: ${stderr}`));
  });
  let id = 0;
  const request = (method: string, params: Record<string, unknown> = {}) =>
    new Promise<Record<string, unknown>>((resolve, reject) => {
      pending.set(++id, { resolve, reject });
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  const result = async <T>(method: string, params: Record<string, unknown> = {}) =>
    (await request(method, params))["result"] as T;
  return {
    start: async () => {
      const init = await result<{ instructions: string }>("initialize", {
        protocolVersion: "2025-11-25",
        capabilities: {},
        clientInfo: { name: "claude-code", version: "relay-suite" },
      });
      child.stdin.write(
        `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`,
      );
      return init.instructions;
    },
    tools: async () => (await result<{ tools: unknown[] }>("tools/list")).tools,
    call: async (name: string, args: Record<string, unknown> = {}): Promise<CallResult> => {
      const { isError, content } = await result<{
        isError?: boolean;
        content: Array<{ text: string }>;
      }>("tools/call", { name, arguments: args });
      const text = content[0]!.text;
      return {
        isError: isError === true,
        text,
        body: name === "prime" ? text : JSON.parse(text),
      };
    },
    request,
    stop: () => child.kill(),
  };
}

const names = (tools: unknown[]) => tools.map((tool) => (tool as { name: string }).name);

describe("rotta mcp", () => {
  test("works in the session's project and the one a call names, with the session's hooks", async () => {
    await writeConfig({ url: server.url, hooks: { after_task: "Run the relay check — twice" } });
    const r = relay(join(home, "plain"), { ROTTA_PROJECT: "things" });
    try {
      const instructions = await r.start();
      expect(instructions).toContain("Load procedures with `prime`");
      expect(instructions).toContain("  project: things (from ROTTA_PROJECT)");
      expect(instructions).toContain(`  server: ${server.url}`);
      expect(await r.tools()).toEqual(serverTools);

      const here = await r.call("create", { title: "here", type: "note" });
      expect(here.isError, here.text).toBe(false);
      const there = await r.call("create", { title: "there", type: "note", project: "elsewhere" });
      expect(there.isError, there.text).toBe(false);
      const shown = await r.call("show", {
        ids: [there.body.id],
        project: "elsewhere",
        fields: ["title", "created_by"],
      });
      expect(shown.body.items[0]).toEqual({
        title: "there",
        created_by: {
          user: testOwner,
          agent: "claude-code",
          host: "relay-host",
          session: "relay-session",
        },
      });
      const titles = (await r.call("list", { fields: ["title"] })).body.items.map(
        (thing: { title: string }) => thing.title,
      );
      expect(titles).toContain("here");
      expect(titles).not.toContain("there");

      const implementing = await r.call("prime", { topic: "implementing" });
      expect(implementing.body).toContain("Run the relay check — twice");
      const prompts = (await r.request("prompts/list"))["result"] as { prompts: unknown[] };
      expect(names(prompts.prompts)).toContain("execute");
    } finally {
      r.stop();
    }
  });

  test("a call naming an absent project is refused until create_project makes it", async () => {
    await writeConfig({ url: server.url });
    const r = relay(join(home, "plain"), { ROTTA_PROJECT: "things" });
    try {
      await r.start();
      expect(await r.tools()).toEqual(serverTools);
      const refused = await r.call("list", { project: "absent" });
      expect(refused.isError).toBe(true);
      expect(refused.body).toMatchObject({ code: "unknown_project", project: "absent" });
      expect(refused.body.existing).toEqual(expect.arrayContaining(["things", "elsewhere"]));
      expect(refused.body.message).toContain("create_project");
      const created = await r.call("create_project", { project: "absent" });
      expect(created.isError, created.text).toBe(false);
      const listed = await r.call("list", { project: "absent" });
      expect(listed.isError, listed.text).toBe(false);
      expect(listed.body).toEqual({ items: [] });
    } finally {
      r.stop();
    }
  });

  test("in a directory with no project, refuses a call with how to name one", async () => {
    await writeConfig({ url: server.url });
    const r = relay(join(home, "plain"));
    try {
      const instructions = await r.start();
      expect(instructions).toContain("  project: none.");
      expect(await r.tools()).toEqual(serverTools);
      const refused = await r.call("ready");
      expect(refused.isError).toBe(true);
      expect(refused.body.code).toBe("no_project");
      expect(refused.body.message).toContain("Pass `project`");
      expect(refused.body.message).toContain("rotta config set project <name> --path");
      const created = await r.call("create_project", { project: "plain-dir" });
      expect(created.isError, created.text).toBe(false);
      const ready = await r.call("ready", { project: "plain-dir" });
      expect(ready.isError, ready.text).toBe(false);
    } finally {
      r.stop();
    }
  });

  test("with the server stopped, lists the bundled tools and works once it's back", async () => {
    const front = await proxy();
    await front.stop();
    await writeConfig({ url: front.url });
    const r = relay(join(home, "plain"), { ROTTA_PROJECT: "things" });
    try {
      const instructions = await r.start();
      expect(instructions).toContain("couldn't be asked for its instructions");
      expect(instructions).toContain("ECONNREFUSED");
      expect(await r.tools()).toEqual(serverTools);
      const refused = await r.call("list");
      expect(refused.isError).toBe(true);
      expect(refused.body.code).toBe("server_unreachable");
      expect(refused.body.fix).toContain("check that the server is running");
      await front.start();
      const listed = await r.call("list");
      expect(listed.isError, listed.text).toBe(false);
    } finally {
      r.stop();
      await front.stop();
    }
  });

  test("when Access refuses the request, lists every tool and names rotta login", async () => {
    const front = await proxy();
    front.setMode("access");
    await writeConfig({ url: front.url });
    const r = relay(join(home, "plain"), { ROTTA_PROJECT: "things" });
    try {
      const instructions = await r.start();
      expect(instructions).toContain("rotta login");
      expect(await r.tools()).toEqual(serverTools);
      const refused = await r.call("list");
      expect(refused.isError).toBe(true);
      expect(refused.body.code).toBe("not_signed_in");
      expect(refused.body.message).toContain("HTTP 302");
      expect(refused.body.fix).toContain(`rotta login ${new URL(front.url).origin}`);
      const prompt = await r.request("prompts/get", { name: "triage" });
      expect((prompt["error"] as { message: string }).message).toContain("rotta login");
      front.setMode("pass");
      const listed = await r.call("list");
      expect(listed.isError, listed.text).toBe(false);
    } finally {
      r.stop();
      await front.stop();
    }
  });
});
