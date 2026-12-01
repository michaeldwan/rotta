import { createExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { access } from "../src/access.ts";
import { createWorker } from "../src/index.ts";
import { changesOf, snapshot, toolResult } from "./helpers.ts";

const { worker } = createWorker({ name: "things-access-test", auth: access() });
const origin = "https://things.example";
const project = "access-test";
const changesPath = `/${project}/-/api/changes`;

const context = (getIdentity?: CloudflareAccessContext["getIdentity"]): ExecutionContext => {
  const ctx = createExecutionContext();
  if (getIdentity !== undefined) {
    Object.defineProperty(ctx, "access", { value: { aud: "test", getIdentity } });
  }
  return ctx;
};

const emailIdentity = () => Promise.resolve({ email: "Access@Example.COM" });

const withEmail = (path: string, options?: RequestInit) =>
  worker.fetch(new Request(`${origin}${path}`, options), env, context(emailIdentity));

describe("the Access Worker", () => {
  it.each([
    { reason: "no Access context", lookup: undefined },
    { reason: "missing identity", lookup: async () => undefined },
    { reason: "service token without email", lookup: async () => ({ name: "build" }) },
    { reason: "blank email", lookup: async () => ({ email: " " }) },
    {
      reason: "identity lookup failure",
      lookup: async () => {
        throw new Error("identity unavailable");
      },
    },
  ])("protects every surface with $reason", async ({ lookup }) => {
    const ctx = context(lookup);
    const requests = [
      new Request(origin),
      new Request(`${origin}/mcp`, { method: "POST" }),
      new Request(`${origin}/_/import`, { method: "POST" }),
      new Request(`${origin}/_/export?project=${project}`),
      new Request(`${origin}${changesPath}`, { headers: { upgrade: "websocket", origin } }),
    ];
    for (const request of requests) {
      request.headers.set("x-things-user", "forged@example.com");
      expect((await worker.fetch(request, env, ctx)).status).toBe(401);
    }
    expect((await worker.fetch(new Request(`${origin}/_/health`), env, ctx)).status).toBe(200);
  });

  it("passes authenticated requests to the store and overwrites a forged actor header", async () => {
    expect((await withEmail("/")).status).toBe(200);
    expect(await (await withEmail("/_/me")).json()).toEqual({ user: "access@example.com" });
    const imported = await withEmail("/_/import", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ project, snapshot: snapshot() }),
    });
    expect(imported.status, await imported.text()).toBe(200);
    const created = await toolResult<{ id: number }>(
      await withEmail("/mcp", {
        method: "POST",
        headers: {
          accept: "application/json, text/event-stream",
          "content-type": "application/json",
          "x-things-project": project,
          "x-things-user": "forged@example.com",
          "mcp-protocol-version": "2026-07-28",
          "mcp-method": "tools/call",
          "mcp-name": "create",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "create",
            arguments: { title: "Created through Access" },
            _meta: {
              "io.modelcontextprotocol/protocolVersion": "2026-07-28",
              "io.modelcontextprotocol/clientInfo": { name: "claude-code", version: "test" },
              "io.modelcontextprotocol/clientCapabilities": {},
            },
          },
        }),
      }),
    );
    expect(created.id).toBeGreaterThan(0);
    const exported = await withEmail(`/_/export?project=${project}`);
    expect(exported.status).toBe(200);
    const { snapshot: data } = await exported.json<{ snapshot: ReturnType<typeof snapshot> }>();
    const actors = data.tables["actors"]!.rows;
    expect(actors.map((row) => row[1])).toContain("access@example.com");
    expect(actors.map((row) => row[1])).not.toContain("forged@example.com");

    const changes = changesOf(
      await withEmail(changesPath, { headers: { upgrade: "websocket", origin } }),
    );
    try {
      const initial = await changes.next();
      expect(initial).toBeGreaterThan(0);
      const closed = await withEmail(`/${project}/-/api/things/${created.id}/status`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ from: "open", status: "done", message: "Test live update" }),
      });
      expect(closed.status, await closed.text()).toBe(200);
      expect(await changes.next()).toBeGreaterThan(initial);
    } finally {
      changes.socket.close();
    }
  });

  it("uses a local identity only on loopback", async () => {
    const local = { ...env, THINGS_DEV_EMAIL: "Local@EXAMPLE.com" };
    const who = (base: string) => worker.fetch(new Request(`${base}/_/me`), local, context());
    expect(await (await who("http://127.0.0.1:8787")).json()).toEqual({
      user: "local@example.com",
    });
    expect((await who(origin)).status).toBe(401);
    expect(
      (await worker.fetch(new Request("http://127.0.0.1:8787/_/me"), env, context())).status,
    ).toBe(401);
  });
});
