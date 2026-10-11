import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { FetchLike } from "@modelcontextprotocol/sdk/shared/transport.js";
import { credentials } from "../importAuth.ts";
import { importProject } from "../import.ts";
import { importFixture } from "./importFixture.ts";

const origin = "https://worker.example";
const issuer = "https://signin.example";
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const stop of cleanup.splice(0).reverse()) await stop();
});

const body = async (request: IncomingMessage) => {
  let text = "";
  for await (const chunk of request) text += chunk.toString();
  return text;
};

interface StandInOptions {
  resource?: Record<string, unknown>;
  metadata?: Record<string, unknown>;
  callback?: (url: URL) => void;
  registrationStatus?: number;
  registrationBody?: unknown;
  tokenStatus?: number;
  tokenBody?: unknown;
  importStatus?: number;
}

// HTTPS OAuth requests are routed to a real HTTP stand-in on loopback. Browser
// redirects reach the CLI's real loopback listener -- callback handling isn't mocked.
const standIn = async (options: StandInOptions = {}) => {
  const requests: Array<{ path: string; authorization: string | undefined; body: string }> = [];
  let registered: Record<string, unknown> | undefined;
  let authorized: URL | undefined;
  let callbackStatus: number | undefined;
  const handler = async (request: IncomingMessage, response: ServerResponse) => {
    const url = new URL(request.url!, origin);
    const text = await body(request);
    requests.push({ path: url.pathname, authorization: request.headers.authorization, body: text });
    const json = (value: unknown, status = 200) =>
      response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value));
    switch (url.pathname) {
      case "/.well-known/oauth-protected-resource":
        json({
          resource: origin,
          authorization_servers: [issuer],
          scopes_supported: ["things"],
          ...options.resource,
        });
        return;
      case "/.well-known/oauth-authorization-server":
        json({
          issuer,
          authorization_endpoint: `${issuer}/browser-sign-in`,
          token_endpoint: `${issuer}/issue-token`,
          registration_endpoint: `${issuer}/register-cli`,
          response_types_supported: ["code"],
          code_challenge_methods_supported: ["S256"],
          token_endpoint_auth_methods_supported: ["none"],
          authorization_response_iss_parameter_supported: true,
          scopes_supported: ["things", "offline_access"],
          client_id_metadata_document_supported: true,
          ...options.metadata,
        });
        return;
      case "/register-cli":
        registered = JSON.parse(text) as Record<string, unknown>;
        json(
          options.registrationBody ?? { ...registered, client_id: "registered-cli" },
          options.registrationStatus ?? 201,
        );
        return;
      case "/browser-sign-in": {
        authorized = url;
        expect(url.searchParams.get("client_id")).toBe("registered-cli");
        expect(url.searchParams.get("scope")).toBe("things");
        expect(url.searchParams.get("resource")).toBe(origin);
        expect(url.searchParams.get("response_type")).toBe("code");
        expect(url.searchParams.get("code_challenge_method")).toBe("S256");
        const redirect = url.searchParams.get("redirect_uri")!;
        expect(registered?.["redirect_uris"]).toEqual([redirect]);
        const callback = new URL(redirect);
        expect(callback.hostname).toBe("127.0.0.1");
        expect(callback.port).not.toBe("");
        callback.searchParams.set("state", url.searchParams.get("state")!);
        callback.searchParams.set("code", "one-use-code");
        callback.searchParams.set("iss", issuer);
        options.callback?.(callback);
        response.writeHead(302, { location: callback.href }).end();
        return;
      }
      case "/issue-token": {
        const params = new URLSearchParams(text);
        expect(params.get("grant_type")).toBe("authorization_code");
        expect(params.get("client_id")).toBe("registered-cli");
        expect(params.get("code")).toBe("one-use-code");
        expect(params.get("resource")).toBe(origin);
        expect(params.get("redirect_uri")).toBe(authorized?.searchParams.get("redirect_uri"));
        const verifier = params.get("code_verifier")!;
        expect(verifier).toMatch(/^[A-Za-z0-9._~-]{43,128}$/);
        expect(createHash("sha256").update(verifier).digest("base64url")).toBe(
          authorized?.searchParams.get("code_challenge"),
        );
        json(
          options.tokenBody ?? {
            access_token: "opaque-import-token",
            token_type: "Bearer",
            scope: "things",
            expires_in: 3600,
          },
          options.tokenStatus ?? 200,
        );
        return;
      }
      case "/_/import":
        if (options.importStatus === 307)
          response.setHeader("location", "https://other.example/import");
        expect(request.headers.authorization).toBe("Bearer opaque-import-token");
        expect(request.headers["cf-access-token"]).toBeUndefined();
        json({ project: "scratch-import", imported: { things: 1 } }, options.importStatus ?? 200);
        return;
      default:
        json({ error: "not_found" }, 404);
    }
  };
  const server = createServer((request, response) => {
    void handler(request, response).catch((error: Error) => {
      response.writeHead(500).end(error.message);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no stand-in address");
  const base = `http://127.0.0.1:${address.port}`;
  cleanup.push(
    () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  );
  const fetchFn: FetchLike = (input, init) => {
    const url = new URL(input);
    expect([origin, issuer]).toContain(url.origin);
    return fetch(new URL(url.pathname + url.search, base), init);
  };
  const openBrowser = async (url: URL) => {
    // The stand-in plays the browser's sign-in, then follows the
    // authorization redirect over HTTP to the importer's callback port.
    const response = await fetch(new URL(url.pathname + url.search, base), { redirect: "manual" });
    expect(response.status, await response.clone().text()).toBe(302);
    const result = await fetch(response.headers.get("location")!);
    callbackStatus = result.status;
    await result.text();
  };
  const assertClosed = async () => {
    const redirects = registered?.["redirect_uris"] as string[] | undefined;
    expect(redirects).toHaveLength(1);
    await expect(fetch(redirects![0]!)).rejects.toThrow();
  };
  return {
    fetchFn,
    openBrowser,
    requests,
    assertClosed,
    get callbackStatus() {
      return callbackStatus;
    },
  };
};

const fixture = async () => {
  const dir = await mkdtemp(join(tmpdir(), "things-import-auth-"));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "snapshot.db");
  importFixture(path);
  return path;
};

describe("worker-import browser sign-in", () => {
  it("discovers endpoints, registers a public client, verifies PKCE, and imports with a bearer token", async () => {
    const server = await standIn();
    const result = await importProject(await fixture(), origin, "scratch-import", server);
    expect(JSON.parse(result)).toMatchObject({ project: "scratch-import" });
    expect(server.callbackStatus).toBe(200);
    const registration = JSON.parse(
      server.requests.find((request) => request.path === "/register-cli")!.body,
    );
    expect(registration).toMatchObject({
      client_name: "things worker-import",
      grant_types: ["authorization_code"],
      token_endpoint_auth_method: "none",
      scope: "things",
    });
    const imported = JSON.parse(
      server.requests.find((request) => request.path === "/_/import")!.body,
    );
    expect(imported.snapshot.tables.things.rows[0]).toContainEqual({
      $base64: "AAECAwQFBgcICQoLDA0ODw==",
    });
    expect(server.requests.filter((request) => request.authorization)).toHaveLength(1);
    await server.assertClosed();
  });

  it("skips sign-in on IPv4, IPv6 and localhost, but refuses remote HTTP before any requests", async () => {
    const fetchFn = vi.fn();
    const openBrowser = vi.fn();
    for (const url of ["http://localhost:8787", "http://127.0.0.1:8787", "http://[::1]:8787"])
      expect(await credentials(url, { fetchFn, openBrowser })).toEqual({});
    await expect(credentials("http://worker.example", { fetchFn, openBrowser })).rejects.toThrow(
      "https",
    );
    expect(fetchFn).not.toHaveBeenCalled();
    expect(openBrowser).not.toHaveBeenCalled();
  });

  it.each([
    { resource: { resource: `${origin}/` }, message: "server origin" },
    { resource: { authorization_servers: [] }, message: "didn't name" },
    { resource: { authorization_servers: ["http://signin.example"] }, message: "https" },
    { metadata: { issuer: "https://other.example" }, message: "issuer didn't match" },
    { metadata: { registration_endpoint: undefined }, message: "dynamic client registration" },
    { metadata: { authorization_endpoint: "http://signin.example/authorize" }, message: "https" },
    { metadata: { token_endpoint: "http://signin.example/token" }, message: "https" },
    { metadata: { registration_endpoint: "http://signin.example/register" }, message: "https" },
    { metadata: { code_challenge_methods_supported: ["plain"] }, message: "PKCE S256" },
    { metadata: { scopes_supported: ["offline_access"] }, message: "things scope" },
  ])("refuses unusable metadata: $message", async ({ message, ...options }) => {
    const server = await standIn(options);
    const openBrowser = vi.fn();
    await expect(credentials(origin, { ...server, openBrowser })).rejects.toThrow(message);
    expect(openBrowser).not.toHaveBeenCalled();
    expect(server.requests.some((request) => request.path === "/register-cli")).toBe(false);
  });

  it("refuses missing or malformed metadata without guessing endpoints", async () => {
    for (const reply of [
      () => new Response("", { status: 404 }),
      () => Response.json({ resource: 42 }),
    ]) {
      const openBrowser = vi.fn();
      await expect(
        credentials(origin, { openBrowser, fetchFn: async () => reply() }),
      ).rejects.toThrow();
      expect(openBrowser).not.toHaveBeenCalled();
    }
  });

  it.each([
    {
      registrationStatus: 400,
      registrationBody: {
        error: "invalid_client_metadata",
        error_description: "registration refused",
      },
    },
    { registrationBody: { client_id: "missing-redirects" } },
  ])("cleans up after failed registration", async (options) => {
    const server = await standIn(options);
    const openBrowser = vi.fn();
    await expect(credentials(origin, { ...server, openBrowser })).rejects.toThrow();
    expect(openBrowser).not.toHaveBeenCalled();
    await server.assertClosed();
  });

  it.each([
    {
      callback: (url: URL) => url.searchParams.set("state", "wrong"),
      message: "state didn't match",
    },
    { callback: (url: URL) => url.searchParams.delete("state"), message: "state didn't match" },
    { callback: (url: URL) => url.searchParams.delete("code"), message: "authorization code" },
    {
      callback: (url: URL) => url.searchParams.append("code", "second"),
      message: "authorization code",
    },
    {
      callback: (url: URL) => url.searchParams.set("error", "access_denied"),
      message: "access_denied",
    },
    {
      callback: (url: URL) => url.searchParams.delete("iss"),
      message: "issuer didn't match",
    },
    {
      callback: (url: URL) => url.searchParams.set("iss", "https://other.example"),
      message: "issuer didn't match",
    },
  ])("rejects the real loopback callback: $message", async ({ message, ...options }) => {
    const server = await standIn(options);
    await expect(credentials(origin, server)).rejects.toThrow(message);
    expect(server.callbackStatus).toBe(400);
    expect(server.requests.some((request) => request.path === "/issue-token")).toBe(false);
    await server.assertClosed();
  });

  it.each([
    {
      tokenStatus: 400,
      tokenBody: { error: "invalid_grant", error_description: "code expired" },
      message: "code expired",
    },
    { tokenBody: { token_type: "Bearer" }, message: undefined },
    { tokenBody: { access_token: "", token_type: "Bearer" }, message: "bearer access token" },
    { tokenBody: { access_token: "token", token_type: "Basic" }, message: "bearer access token" },
    {
      tokenBody: { access_token: "token", token_type: "Bearer", scope: "offline_access" },
      message: "things scope",
    },
  ])("never imports after token exchange failure", async ({ message, ...options }) => {
    const server = await standIn(options);
    await expect(importProject(await fixture(), origin, "scratch-import", server)).rejects.toThrow(
      message,
    );
    expect(server.requests.some((request) => request.path === "/_/import")).toBe(false);
    await server.assertClosed();
  });

  it("times out, ignores unrelated paths and methods, and closes its listener", async () => {
    const server = await standIn();
    const openBrowser = async (url: URL) => {
      const callback = new URL(url.searchParams.get("redirect_uri")!);
      expect((await fetch(new URL("/favicon.ico", callback))).status).toBe(404);
      expect((await fetch(callback, { method: "POST" })).status).toBe(405);
    };
    await expect(credentials(origin, { ...server, openBrowser, timeoutMs: 250 })).rejects.toThrow(
      "timeout",
    );
    await server.assertClosed();
  });

  it("cleans up on cancellation and browser launch failure", async () => {
    for (const failBrowser of [false, true]) {
      const server = await standIn();
      const controller = new AbortController();
      const openBrowser = async () => {
        if (failBrowser) throw new Error("browser failed");
        controller.abort(new Error("cancelled"));
      };
      await expect(
        credentials(origin, { ...server, openBrowser, signal: controller.signal }),
      ).rejects.toThrow(failBrowser ? "browser failed" : "cancelled");
      await server.assertClosed();
    }
  });

  it.each([409, 307])(
    "reports HTTP %i without retrying or forwarding the bearer token",
    async (importStatus) => {
      const server = await standIn({ importStatus });
      await expect(
        importProject(await fixture(), origin, "scratch-import", server),
      ).rejects.toThrow(`HTTP ${importStatus}`);
      expect(server.requests.filter((request) => request.path === "/_/import")).toHaveLength(1);
      await server.assertClosed();
    },
  );

  it("refuses live-looking paths and unknown tables before sign-in", async () => {
    const server = await standIn();
    await expect(
      importProject("/scratch/projects/live.db", origin, "scratch-import", server),
    ).rejects.toThrow("backup snapshot");
    const path = await fixture();
    const db = new DatabaseSync(path);
    db.exec("CREATE TABLE unrelated (id INTEGER)");
    db.close();
    await expect(importProject(path, origin, "scratch-import", server)).rejects.toThrow(
      "unknown tables unrelated",
    );
    expect(server.requests).toHaveLength(0);
  });

  it("accepts omitted token scope as the requested scope, as OAuth permits", async () => {
    const server = await standIn({
      tokenBody: { access_token: "opaque-import-token", token_type: "Bearer" },
    });
    expect(await credentials(origin, server)).toEqual({
      authorization: "Bearer opaque-import-token",
    });
    await server.assertClosed();
  });
});
