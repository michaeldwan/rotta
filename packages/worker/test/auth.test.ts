import OAuthProvider from "@cloudflare/workers-oauth-provider";
import { createExecutionContext, SELF } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import { renewSession, thirtyDays } from "../src/auth.ts";
import {
  Browser,
  authPath,
  base64url,
  origin,
  register,
  registration,
  signIn,
  tokens,
  verifier,
} from "./signIn.ts";
import { cimdDocuments, githubAccounts, githubCalls } from "./github.ts";
import { tool } from "./helpers.ts";

const sessionName = "__Host-things-session";
const bearer = (token: string, path = "/mcp") =>
  SELF.fetch(`${origin}${path}`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: "{}",
  });
const expectChallenge = async (response: Response) => {
  expect(response.status).toBe(401);
  expect(response.headers.get("www-authenticate")).toContain('scope="things"');
  expect(response.headers.get("www-authenticate")).toContain(
    `resource_metadata="${origin}/.well-known/oauth-protected-resource"`,
  );
};

describe("GitHub browser sign-in", () => {
  it("returns a person to the dashboard with a signed 30-day session", async () => {
    const browser = new Browser();
    const start = await browser.fetch("/things/?view=ready");
    const github = new URL(start.headers.get("location")!);
    expect(github.searchParams.get("code_challenge_method")).toBe("S256");
    expect(github.searchParams.get("redirect_uri")).toBe(`${origin}/_/auth/github/callback`);
    const response = await browser.callback(start, "MD@Example.com");
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("/things/?view=ready");
    const session = response.headers
      .getAll("set-cookie")
      .find((value) => value.startsWith(sessionName))!;
    for (const attribute of [
      "Path=/",
      "Secure",
      "HttpOnly",
      "SameSite=Lax",
      `Max-Age=${thirtyDays}`,
    ])
      expect(session).toContain(attribute);
    expect(session).not.toContain("Domain=");
    expect(await (await browser.fetch("/_/me")).json()).toEqual({
      user: "md",
      email: "MD@Example.com",
    });
    const exchange = githubCalls.findLast((req) => req.method === "POST")!;
    const form = new URLSearchParams(exchange.body);
    const expected = base64url(
      new Uint8Array(
        await crypto.subtle.digest("SHA-256", new TextEncoder().encode(form.get("code_verifier")!)),
      ),
    );
    expect(expected).toBe(github.searchParams.get("code_challenge"));
    expect(form.get("client_secret")).toBe(env.GITHUB_CLIENT_SECRET);
  });

  it("slides expiry when used and refuses expired, tampered or foreign cookies", async () => {
    const browser = new Browser();
    await browser.callback(await browser.fetch("/"), "md@example.com");
    const cookie = browser.cookies.get(sessionName)!;
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now + 24 * 60 * 60 * 1000);
    try {
      expect((await browser.fetch("/_/me")).status).toBe(200);
      expect(browser.cookies.get(sessionName)).not.toBe(cookie);
      const expired = new Headers();
      await renewSession(new Request(`${origin}/`), env, expired, "md@example.com");
      clock.mockReturnValue(now + (thirtyDays + 24 * 60 * 60 + 1) * 1000);
      expect((await browser.fetch("/_/me")).status).toBe(302);
    } finally {
      clock.mockRestore();
    }
    browser.cookies.set(sessionName, `${cookie.slice(0, -5)}wrong`);
    expect((await browser.fetch("/_/me")).status).toBe(302);
    const foreign = new Headers();
    await renewSession(new Request("https://elsewhere.example/"), env, foreign, "md@example.com");
    browser.cookies.set(
      sessionName,
      foreign
        .get("set-cookie")!
        .split(";")[0]!
        .slice(sessionName.length + 1),
    );
    expect((await browser.fetch("/_/me")).status).toBe(302);
  });

  it("refuses a callback without its browser or after its login expired", async () => {
    const browser = new Browser();
    const start = await browser.fetch("/");
    expect((await new Browser().callback(start, "md@example.com")).status).toBe(400);
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 601_000);
    try {
      expect((await browser.callback(start, "md@example.com")).status).toBe(400);
    } finally {
      clock.mockRestore();
    }
  });

  it("matches only verified emails, including addresses beyond the first page", async () => {
    githubAccounts.set("many", [
      ...Array.from({ length: 100 }, (_, index) => ({
        email: `other${index}@example.com`,
        verified: true,
      })),
      { email: "ann@example.com", verified: true },
    ]);
    const browser = new Browser();
    expect((await browser.callback(await browser.fetch("/"), "many")).status).toBe(302);
    expect(await (await browser.fetch("/_/me")).json()).toEqual({
      user: "ann",
      email: "ann@example.com",
    });
    githubAccounts.set("unverified", [
      { email: "md@example.com", verified: false },
      { email: "<stranger>@example.com", verified: true },
    ]);
    const stranger = new Browser();
    const response = await stranger.callback(await stranger.fetch("/"), "unverified");
    expect(response.status).toBe(403);
    expect(await response.text()).toContain("&#60;stranger&#62;@example.com");
    expect(stranger.cookies.has(sessionName)).toBe(false);
  });

  it("requires a session for WebSockets and preserves the dashboard write guard", async () => {
    const login = await signIn("md@example.com");
    const created = await SELF.fetch(`${origin}/mcp`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${login.access_token}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "x-things-project": "auth-socket",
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
          arguments: { title: "socket" },
          _meta: {
            "io.modelcontextprotocol/protocolVersion": "2026-07-28",
            "io.modelcontextprotocol/clientInfo": { name: "test", version: "1" },
            "io.modelcontextprotocol/clientCapabilities": {},
          },
        },
      }),
    });
    expect(created.status, await created.clone().text()).toBe(200);
    const path = "/auth-socket/-/api/changes";
    expect(
      (await new Browser().fetch(path, { headers: { upgrade: "websocket", origin } })).status,
    ).toBe(401);
    expect(
      (
        await SELF.fetch(`${origin}${path}`, {
          headers: { upgrade: "websocket", origin, authorization: `Bearer ${login.access_token}` },
        })
      ).status,
    ).toBe(401);
    const socket = await login.browser.fetch(path, { headers: { upgrade: "websocket", origin } });
    expect(socket.status).toBe(101);
    socket.webSocket!.accept();
    socket.webSocket!.close(1000);
    const write = await login.browser.fetch("/auth-socket/-/api/things/1/status", {
      method: "POST",
      headers: { origin: "https://elsewhere.example", "content-type": "application/json" },
      body: JSON.stringify({ from: "open", status: "canceled" }),
    });
    expect(write.status).toBe(403);
  });
});

describe("MCP authorization", () => {
  it("refuses a token granted without things on every protected route", async () => {
    const client = await register();
    const browser = new Browser();
    const callback = await browser.callback(
      await browser.fetch(await authPath(client, origin, "offline_access")),
      "md@example.com",
    );
    const issued = await tokens(client, callback);
    for (const path of ["/mcp", "/_/import", "/_/export"]) {
      const response = await bearer(issued.access_token, path);
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ error: "insufficient_scope" });
      const challenge = response.headers.get("www-authenticate");
      expect(challenge).toContain('error="insufficient_scope"');
      expect(challenge).toContain('scope="things"');
      expect(challenge).toContain(
        `resource_metadata="${origin}/.well-known/oauth-protected-resource"`,
      );
    }
  });

  it("grants things to a client omitting scope", async () => {
    const client = await register();
    const browser = new Browser();
    const url = new URL(await authPath(client), origin);
    url.searchParams.delete("scope");
    const callback = await browser.callback(
      await browser.fetch(url.pathname + url.search),
      "md@example.com",
    );
    // The token request omits scope too; it inherits the granted scope.
    const issued = await tokens(client, callback);
    expect(
      (await tool(undefined, "", "prime", {}, { authorization: `Bearer ${issued.access_token}` }))
        .status,
    ).toBe(200);
    expect((await bearer(issued.access_token, "/_/import")).status).toBe(400);
  });

  it("publishes discovery, DCR and CIMD and protects import with the same resource", async () => {
    const metadata = (await (
      await SELF.fetch(`${origin}/.well-known/oauth-authorization-server`)
    ).json()) as Record<string, unknown>;
    expect(metadata).toMatchObject({
      issuer: origin,
      authorization_endpoint: `${origin}/authorize`,
      token_endpoint: `${origin}/oauth/token`,
      registration_endpoint: `${origin}/oauth/register`,
      client_id_metadata_document_supported: true,
      protected_resources: [origin],
    });
    expect(
      await (await SELF.fetch(`${origin}/.well-known/oauth-protected-resource/mcp`)).json(),
    ).toMatchObject({
      resource: origin,
      authorization_servers: [origin],
      scopes_supported: ["things"],
    });
    await expectChallenge(await SELF.fetch(`${origin}/mcp`));
    await expectChallenge(await SELF.fetch(`${origin}/_/import`, { method: "POST" }));
    const login = await signIn("md@example.com");
    // Invalid input reaches the import handler, rather than being refused by OAuth.
    expect((await bearer(login.access_token, "/_/import")).status).toBe(400);
    const client = { client_id: "https://client.example/metadata.json" };
    cimdDocuments.set(client.client_id, {
      client_id: client.client_id,
      client_name: "CIMD client",
      redirect_uris: ["http://127.0.0.1:4242/callback"],
      token_endpoint_auth_method: "none",
    });
    const browser = new Browser();
    const callback = await browser.callback(
      await browser.fetch(await authPath(client)),
      "md@example.com",
    );
    await tokens(client, callback);
  });

  it("signs in only clients whose callback is on the user's own computer", async () => {
    for (const callbacks of [
      ["https://elsewhere.example/callback"],
      ["http://127.0.0.1:4242/callback", "https://elsewhere.example/callback"],
    ]) {
      const refused = await registration(callbacks);
      expect(refused.status).toBe(400);
      expect(await refused.json()).toMatchObject({ error: "invalid_redirect_uri" });
    }
    // A client named by a metadata URL never registers, so /authorize checks too.
    const client = { client_id: "https://elsewhere.example/metadata.json" };
    cimdDocuments.set(client.client_id, {
      client_id: client.client_id,
      client_name: "Remote client",
      redirect_uris: ["https://elsewhere.example/callback"],
      token_endpoint_auth_method: "none",
    });
    const url = new URL(await authPath(client), origin);
    url.searchParams.set("redirect_uri", "https://elsewhere.example/callback");
    const browser = new Browser();
    const response = await browser.fetch(url.pathname + url.search);
    expect(response.status).toBe(400);
    expect(response.headers.get("location")).toBeNull();
    expect(response.headers.get("x-frame-options")).toBe("DENY");
    expect(await response.text()).toContain("elsewhere.example");
    expect(browser.cookies.size).toBe(0);
  });

  it("goes straight to GitHub, and refuses a callback from another browser", async () => {
    const client = await register();
    const browser = new Browser();
    const start = await browser.fetch(await authPath(client));
    expect(new URL(start.headers.get("location")!).origin).toBe("https://github.com");
    expect((await new Browser().callback(start, "md@example.com")).status).toBe(400);
  });

  it("issues nothing for a non-person", async () => {
    const client = await register();
    const browser = new Browser();
    const before = (await env.OAUTH_KV.list({ prefix: "grant:" })).keys.length;
    const response = await browser.callback(
      await browser.fetch(await authPath(client)),
      "stranger@example.com",
    );
    expect(response.status).toBe(403);
    expect(response.headers.get("location")).toBeNull();
    expect(browser.cookies.has(sessionName)).toBe(false);
    expect((await env.OAUTH_KV.list({ prefix: "grant:" })).keys).toHaveLength(before);
  });

  it("challenges malformed, expired and foreign bearer tokens, and doesn't accept a dashboard cookie", async () => {
    await expectChallenge(await bearer("not-a-token"));
    const login = await signIn("md@example.com");
    await expectChallenge(await login.browser.fetch("/mcp", { method: "POST" }));
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 3_601_000);
    try {
      await expectChallenge(await bearer(login.access_token));
    } finally {
      clock.mockRestore();
    }
    const foreign = new OAuthProvider({
      apiRoute: "/mcp",
      apiHandler: { fetch: () => new Response() },
      defaultHandler: { fetch: () => new Response() },
      authorizeEndpoint: "/authorize",
      tokenEndpoint: "/oauth/token",
      clientRegistrationEndpoint: "/oauth/register",
      resourceMetadata: {
        resource: "https://foreign.example",
        authorization_servers: ["https://foreign.example"],
      },
    });
    const context = createExecutionContext();
    const registered = await foreign.fetch(
      new Request("https://foreign.example/oauth/register", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          redirect_uris: ["http://127.0.0.1:4242/callback"],
          token_endpoint_auth_method: "none",
        }),
      }),
      env,
      context,
    );
    const client = (await registered.json()) as { client_id: string };
    // Use the foreign provider's helpers solely to issue a token for the wrong audience.
    const { getOAuthApi } = await import("@cloudflare/workers-oauth-provider");
    const options = {
      apiRoute: "/mcp",
      apiHandler: { fetch: () => new Response() },
      defaultHandler: { fetch: () => new Response() },
      authorizeEndpoint: "/authorize",
      tokenEndpoint: "/oauth/token",
      resourceMetadata: {
        resource: "https://foreign.example",
        authorization_servers: ["https://foreign.example"],
      },
    };
    const oauth = getOAuthApi(options, env);
    const auth = await oauth.parseAuthRequest(
      new Request(
        "https://foreign.example" + (await authPath(client, "https://foreign.example", "")),
      ),
    );
    const completed = await oauth.completeAuthorization({
      request: auth,
      userId: "md",
      metadata: {},
      scope: [],
      props: { email: "md@example.com" },
    });
    const code = new URL(completed.redirectTo).searchParams.get("code")!;
    const result = await foreign.fetch(
      new Request("https://foreign.example/oauth/token", {
        method: "POST",
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code,
          client_id: client.client_id,
          redirect_uri: "http://127.0.0.1:4242/callback",
          code_verifier: verifier,
        }),
      }),
      env,
      context,
    );
    expect(result.status).toBe(200);
    await expectChallenge(
      await bearer(((await result.json()) as { access_token: string }).access_token),
    );
  });

  it("refreshes tokens and extends the grant to 30 days after use", async () => {
    const login = await signIn("md@example.com");
    const grant = (await env.OAUTH_KV.list({ prefix: "grant:md:" })).keys.find(
      (key) =>
        key.metadata && (key.metadata as { clientId?: string }).clientId === login.client.client_id,
    )!;
    const before = await env.OAUTH_KV.get<{ expiresAt: number }>(grant.name, "json");
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now + 86_400_000);
    try {
      const response = await SELF.fetch(`${origin}/oauth/token`, {
        method: "POST",
        body: new URLSearchParams({
          grant_type: "refresh_token",
          client_id: login.client.client_id,
          refresh_token: login.refresh_token,
          resource: origin,
        }),
      });
      expect(response.status, await response.clone().text()).toBe(200);
      const refreshed = (await response.json()) as { access_token: string; refresh_token: string };
      expect(refreshed.access_token).not.toBe(login.access_token);
      expect(refreshed.refresh_token).not.toBe(login.refresh_token);
      expect((await bearer(refreshed.access_token, "/_/import")).status).toBe(400);
      const after = await env.OAUTH_KV.get<{ expiresAt: number }>(grant.name, "json");
      expect(after!.expiresAt).toBeGreaterThan(before!.expiresAt);
      expect(after!.expiresAt).toBe(Math.floor(Date.now() / 1000) + thirtyDays);
      clock.mockReturnValue(now + (thirtyDays + 86_400 + 1) * 1000);
      const expired = await SELF.fetch(`${origin}/oauth/token`, {
        method: "POST",
        body: new URLSearchParams({
          grant_type: "refresh_token",
          client_id: login.client.client_id,
          refresh_token: refreshed.refresh_token,
        }),
      });
      expect(expired.status).toBe(400);
      expect(await expired.json()).toMatchObject({ error: "invalid_grant" });
    } finally {
      clock.mockRestore();
    }
  });
});
