// Browser sign-in against a stand-in OAuth server, `push` and `pull`
// carrying the token it gives to a server that isn't on loopback, and the
// sign-in `rotta login` stores.
import { describe, expect, it, vi } from "@effect/vitest";
import type { FetchLike } from "@modelcontextprotocol/sdk/shared/transport.js";
import { type Snapshot, snapshotState } from "@rotta/core";
import { Effect, Exit } from "effect";
import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { authorize, saveSignIn } from "../src/credentials.ts";
import { credentials as credentialsEffect, signIn, type SignInOptions } from "../src/signIn.ts";
import { paths } from "../src/StoreDirectory.ts";
import { type PushOptions, pullProject, pushProject } from "../src/transfer.ts";
import { scratchHome } from "./home.ts";
import { onCleanup } from "./processes.ts";
import { withServices } from "./services.ts";
import { emptyStore, projectRows, storeWith } from "./stores.ts";

// Each test runs live: a sign-in's timeout is on the real clock.

/** `credentials` with the platform's services. */
const credentials = (origin: string, options?: SignInOptions) =>
  withServices(credentialsEffect(origin, options));

/** What `effect` failed with: it must fail. */
const failure = <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.flip(effect);

/** A test's async setup, in an Effect. */
const promise = <A>(run: () => Promise<A>) => Effect.promise(run);

/** A sign-in page opener for tests: the Promise function, as an Effect. */
const opener = (open: (url: URL) => Promise<void> | void) => (url: URL) =>
  Effect.tryPromise(async () => open(url));

const origin = "https://worker.example";
const issuer = "https://signin.example";

const body = async (request: IncomingMessage) => {
  let text = "";
  for await (const chunk of request) text += chunk.toString();
  return text;
};

interface StandInOptions {
  accessChallenge?: boolean;
  challengeScope?: string;
  resource?: Record<string, unknown>;
  metadata?: Record<string, unknown>;
  callback?: (url: URL) => void;
  registrationStatus?: number;
  registrationBody?: unknown;
  tokenStatus?: number;
  tokenBody?: unknown;
  importStatus?: number;
  /** What `/_/export` answers with. */
  exported?: Snapshot;
}

// HTTPS OAuth requests are routed to a real HTTP stand-in on loopback. Browser
// redirects reach the CLI's real loopback listener -- callback handling isn't mocked.
const standIn = async (options: StandInOptions = {}) => {
  const resourcePath = options.accessChallenge
    ? "/.well-known/cloudflare-access-protected-resource/"
    : "/.well-known/oauth-protected-resource";
  const audience = options.accessChallenge ? `${origin}/` : origin;
  const scope = options.challengeScope ?? (options.accessChallenge ? undefined : "things");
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
      case "/":
        expect(request.headers.accept).toBe("application/json");
        response.setHeader(
          "www-authenticate",
          `Bearer resource_metadata="${origin}${resourcePath}"${scope ? `, scope="${scope}"` : ""}`,
        );
        json({ error: "invalid_token" }, 401);
        return;
      case resourcePath:
        json({
          resource: audience,
          authorization_servers: [issuer],
          ...(scope ? { scopes_supported: [scope] } : {}),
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
          scopes_supported: scope ? [scope, "offline_access"] : ["offline_access"],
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
        expect(url.searchParams.get("scope")).toBe(scope ?? null);
        expect(url.searchParams.get("resource")).toBe(audience);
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
        expect(params.get("resource")).toBe(audience);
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
            scope,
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
        json({ project: "scratch-import", imported: { things: 1 } }, options.importStatus ?? 200);
        return;
      case "/_/export":
        expect(request.headers.authorization).toBe("Bearer opaque-import-token");
        json({
          project: "scratch-import",
          state: snapshotState(options.exported!),
          snapshot: options.exported,
        });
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
  onCleanup(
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
  const openBrowser = opener(async (url: URL) => {
    // The stand-in plays the browser's sign-in, then follows the
    // authorization redirect over HTTP to the CLI's callback port.
    const response = await fetch(new URL(url.pathname + url.search, base), { redirect: "manual" });
    expect(response.status, await response.clone().text()).toBe(302);
    const result = await fetch(response.headers.get("location")!);
    callbackStatus = result.status;
    await result.text();
  });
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

/** A store whose project `scratch-import` holds the snapshot fixture, and its rows. */
const fixture = promise(async () => {
  const dir = await storeWith("scratch-import");
  return { dir, rows: await projectRows(dir, "scratch-import") };
});

type StandIn = Awaited<ReturnType<typeof standIn>>;

/** `rotta push`, signing in through the stand-in. */
const pushWith = (options: Omit<PushOptions, "server" | "replace" | "signIn">, server: StandIn) =>
  withServices(pushProject({ ...options, server: origin, replace: false, signIn: server }));

/** `rotta push scratch-import https://worker.example`, signing in through the stand-in. */
const push = (dir: string, server: StandIn) => pushWith({ dir, project: "scratch-import" }, server);

describe("browser sign-in", () => {
  it.live(
    "discovers endpoints, registers a public client, verifies PKCE, and pushes with a bearer token",
    () =>
      Effect.gen(function* () {
        const server = yield* promise(() => standIn());
        const { dir, rows } = yield* fixture;
        expect(yield* push(dir, server)).toMatchObject({
          project: "scratch-import",
          server: origin,
        });
        expect(server.callbackStatus).toBe(200);
        const registration = JSON.parse(
          server.requests.find((request) => request.path === "/register-cli")!.body,
        );
        expect(registration).toMatchObject({
          client_name: "rotta CLI",
          grant_types: ["authorization_code"],
          token_endpoint_auth_method: "none",
          scope: "things",
        });
        const imported = JSON.parse(
          server.requests.find((request) => request.path === "/_/import")!.body,
        );
        expect(imported).toEqual({ project: "scratch-import", snapshot: rows });
        expect(server.requests.filter((request) => request.authorization)).toHaveLength(1);
        yield* promise(server.assertClosed);
      }),
  );

  it.live(
    "registers for a refresh token for a sign-in that's stored, and stores what refreshing needs",
    () =>
      Effect.gen(function* () {
        const server = yield* promise(() =>
          standIn({
            accessChallenge: true,
            tokenBody: {
              access_token: "opaque-import-token",
              token_type: "Bearer",
              expires_in: 300,
              refresh_token: "first-refresh",
            },
          }),
        );
        const signedIn = yield* withServices(signIn(origin, { ...server, refresh: true }));
        const registration = server.requests.find(({ path }) => path === "/register-cli")!;
        expect(JSON.parse(registration.body)).toMatchObject({
          grant_types: ["authorization_code", "refresh_token"],
        });
        expect(signedIn).toMatchObject({
          tokens: { access_token: "opaque-import-token", refresh_token: "first-refresh" },
          clientId: "registered-cli",
          issuer,
          metadata: { issuer, token_endpoint: `${issuer}/issue-token` },
          // Access's audience, as advertised: with its trailing slash.
          resource: `${origin}/`,
        });
        yield* promise(server.assertClosed);
        const home = yield* promise(scratchHome);
        yield* withServices(saveSignIn(`${origin}/mcp`, signedIn, home.env));
        expect(yield* withServices(authorize(`${origin}/mcp`, { env: home.env }))).toEqual({
          kind: "bearer",
          token: "opaque-import-token",
        });
      }),
  );

  it.live("discovers Access metadata and accepts a token with fewer scopes than advertised", () =>
    Effect.gen(function* () {
      const server = yield* promise(() =>
        standIn({
          accessChallenge: true,
          resource: { scopes_supported: ["things", "offline_access"] },
          tokenBody: { access_token: "opaque-import-token", token_type: "Bearer", scope: "things" },
        }),
      );
      expect(yield* push((yield* fixture).dir, server)).toMatchObject({ server: origin });
      expect(server.requests.slice(0, 2).map(({ path }) => path)).toEqual([
        "/",
        "/.well-known/cloudflare-access-protected-resource/",
      ]);
      expect(server.requests.filter(({ authorization }) => authorization)).toMatchObject([
        { path: "/_/import", authorization: "Bearer opaque-import-token" },
      ]);
      const registration = server.requests.find(({ path }) => path === "/register-cli")!;
      expect(JSON.parse(registration.body)).not.toHaveProperty("scope");
      yield* promise(server.assertClosed);
    }),
  );

  it.live("requests only the scopes named in the challenge", () =>
    Effect.gen(function* () {
      const server = yield* promise(() =>
        standIn({
          accessChallenge: true,
          challengeScope: "things",
          resource: { scopes_supported: ["things", "offline_access"] },
        }),
      );
      expect(yield* push((yield* fixture).dir, server)).toMatchObject({ server: origin });
      const registration = server.requests.find(({ path }) => path === "/register-cli")!;
      expect(JSON.parse(registration.body)).toHaveProperty("scope", "things");
      yield* promise(server.assertClosed);
    }),
  );

  it.live.each(["http://worker.example/metadata", "not-a-url"])(
    "refuses an invalid resource metadata challenge before opening the browser (%s)",
    (resourceMetadata) =>
      Effect.gen(function* () {
        const openBrowser = vi.fn(() => Effect.void);
        const fetchFn = vi.fn(
          async () =>
            new Response(null, {
              status: 401,
              headers: { "www-authenticate": `Bearer resource_metadata="${resourceMetadata}"` },
            }),
        );
        yield* failure(credentials(origin, { fetchFn, openBrowser }));
        expect(fetchFn).toHaveBeenCalledOnce();
        expect(openBrowser).not.toHaveBeenCalled();
      }),
  );

  it.live("pulls with an Access bearer token", () =>
    Effect.gen(function* () {
      const { rows } = yield* fixture;
      const server = yield* promise(() => standIn({ accessChallenge: true, exported: rows }));
      const dir = yield* promise(emptyStore);
      const pulled = yield* withServices(
        pullProject({
          dir,
          project: "scratch-import",
          server: origin,
          replace: false,
          signIn: server,
        }),
      );
      expect(pulled).toMatchObject({ project: "scratch-import", created: true });
      expect(server.requests.filter((request) => request.authorization)).toHaveLength(1);
      expect(yield* promise(() => projectRows(dir, "scratch-import"))).toEqual(rows);
      yield* promise(server.assertClosed);
    }),
  );

  it.live(
    "skips sign-in on IPv4, IPv6 and localhost, but refuses remote HTTP before any requests",
    () =>
      Effect.gen(function* () {
        const fetchFn = vi.fn();
        const openBrowser = vi.fn(() => Effect.void);
        for (const url of ["http://localhost:8787", "http://127.0.0.1:8787", "http://[::1]:8787"])
          expect(yield* credentials(url, { fetchFn, openBrowser })).toEqual({});
        const refused = yield* failure(
          credentials("http://worker.example", { fetchFn, openBrowser }),
        );
        expect(refused.message).toContain("https");
        expect(fetchFn).not.toHaveBeenCalled();
        expect(openBrowser).not.toHaveBeenCalled();
      }),
  );

  it.live.each([
    { resource: { resource: `${origin}/other` }, message: "server origin" },
    { resource: { resource: "https://other.example" }, message: "server origin" },
    { resource: { authorization_servers: [] }, message: "didn't name" },
    { resource: { authorization_servers: ["http://signin.example"] }, message: "https" },
    { metadata: { issuer: "https://other.example" }, message: "issuer didn't match" },
    { metadata: { registration_endpoint: undefined }, message: "dynamic client registration" },
    { metadata: { authorization_endpoint: "http://signin.example/authorize" }, message: "https" },
    { metadata: { token_endpoint: "http://signin.example/token" }, message: "https" },
    { metadata: { registration_endpoint: "http://signin.example/register" }, message: "https" },
    { metadata: { code_challenge_methods_supported: ["plain"] }, message: "PKCE S256" },
    { metadata: { scopes_supported: ["offline_access"] }, message: "requested OAuth scopes" },
  ])("refuses unusable metadata: $message", ({ message, ...options }) =>
    Effect.gen(function* () {
      const server = yield* promise(() => standIn(options));
      const openBrowser = vi.fn(() => Effect.void);
      const refused = yield* failure(credentials(origin, { ...server, openBrowser }));
      expect(refused.message).toContain(message);
      expect(openBrowser).not.toHaveBeenCalled();
      expect(server.requests.some((request) => request.path === "/register-cli")).toBe(false);
    }),
  );

  it.live("refuses missing or malformed metadata without guessing endpoints", () =>
    Effect.gen(function* () {
      for (const reply of [
        () => new Response("", { status: 404 }),
        () => Response.json({ resource: 42 }),
      ]) {
        const openBrowser = vi.fn(() => Effect.void);
        yield* failure(credentials(origin, { openBrowser, fetchFn: async () => reply() }));
        expect(openBrowser).not.toHaveBeenCalled();
      }
    }),
  );

  it.live("says a server that can't be reached didn't answer, with why", () =>
    Effect.gen(function* () {
      const openBrowser = vi.fn(() => Effect.void);
      const failed = new TypeError("fetch failed", { cause: new Error("no such host") });
      const refused = yield* failure(
        credentials(origin, { openBrowser, fetchFn: () => Promise.reject(failed) }),
      );
      expect(refused).toMatchObject({ message: "the server didn't answer", cause: failed });
      expect(openBrowser).not.toHaveBeenCalled();
    }),
  );

  it.live.each([
    {
      registrationStatus: 400,
      registrationBody: {
        error: "invalid_client_metadata",
        error_description: "registration refused",
      },
    },
    { registrationBody: { client_id: "missing-redirects" } },
  ])("cleans up after failed registration", (options) =>
    Effect.gen(function* () {
      const server = yield* promise(() => standIn(options));
      const openBrowser = vi.fn(() => Effect.void);
      yield* failure(credentials(origin, { ...server, openBrowser }));
      expect(openBrowser).not.toHaveBeenCalled();
      yield* promise(server.assertClosed);
    }),
  );

  it.live.each([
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
  ])("rejects the real loopback callback: $message", ({ message, ...options }) =>
    Effect.gen(function* () {
      const server = yield* promise(() => standIn(options));
      const refused = yield* failure(credentials(origin, server));
      expect(refused.message).toContain(message);
      expect(server.callbackStatus).toBe(400);
      expect(server.requests.some((request) => request.path === "/issue-token")).toBe(false);
      yield* promise(server.assertClosed);
    }),
  );

  it.live.each([
    {
      tokenStatus: 400,
      tokenBody: { error: "invalid_grant", error_description: "code expired" },
      message: "code expired",
    },
    { tokenBody: { token_type: "Bearer" }, message: "" },
    { tokenBody: { access_token: "", token_type: "Bearer" }, message: "bearer access token" },
    { tokenBody: { access_token: "token", token_type: "Basic" }, message: "bearer access token" },
    {
      tokenBody: { access_token: "token", token_type: "Bearer", scope: "offline_access" },
      message: "requested OAuth scopes",
    },
  ])("never pushes after token exchange failure", ({ message, ...options }) =>
    Effect.gen(function* () {
      const server = yield* promise(() => standIn(options));
      const refused = yield* failure(push((yield* fixture).dir, server));
      expect(refused.message).toContain(message);
      expect(server.requests.some((request) => request.path === "/_/import")).toBe(false);
      yield* promise(server.assertClosed);
    }),
  );

  it.live("times out, ignores unrelated paths and methods, and closes its listener", () =>
    Effect.gen(function* () {
      const server = yield* promise(() => standIn());
      const openBrowser = opener(async (url: URL) => {
        const callback = new URL(url.searchParams.get("redirect_uri")!);
        expect((await fetch(new URL("/favicon.ico", callback))).status).toBe(404);
        expect((await fetch(callback, { method: "POST" })).status).toBe(405);
      });
      const refused = yield* failure(
        credentials(origin, { ...server, openBrowser, timeoutMs: 250 }),
      );
      expect(refused.message).toContain("timeout");
      yield* promise(server.assertClosed);
    }),
  );

  it.live("cleans up on interruption and browser launch failure", () =>
    Effect.gen(function* () {
      const interrupted = yield* promise(() => standIn());
      const exit = yield* Effect.exit(
        credentials(origin, { ...interrupted, openBrowser: () => Effect.interrupt }),
      );
      expect(Exit.hasInterrupts(exit)).toBe(true);
      yield* promise(interrupted.assertClosed);

      const failing = yield* promise(() => standIn());
      const refused = yield* failure(
        credentials(origin, {
          ...failing,
          openBrowser: () => Effect.fail(new Error("browser failed")),
        }),
      );
      expect(refused.message).toBe("browser failed");
      yield* promise(failing.assertClosed);
    }),
  );

  it.live.each([409, 307])(
    "reports HTTP %i without retrying or forwarding the bearer token",
    (importStatus) =>
      Effect.gen(function* () {
        const server = yield* promise(() => standIn({ importStatus }));
        const refused = yield* failure(push((yield* fixture).dir, server));
        expect(refused.message).toContain(`HTTP ${importStatus}`);
        expect(server.requests.filter((request) => request.path === "/_/import")).toHaveLength(1);
        yield* promise(server.assertClosed);
      }),
  );

  it.live("refuses a missing project and a live database before sign-in", () =>
    Effect.gen(function* () {
      const server = yield* promise(() => standIn());
      const { dir } = yield* fixture;
      const missing = yield* failure(pushWith({ dir, project: "nope" }, server));
      expect(missing.message).toContain("no project nope");
      const live = yield* failure(
        pushWith(
          { dir, project: "scratch-import", snapshot: paths(dir).database("scratch-import") },
          server,
        ),
      );
      expect(live.message).toContain("live database");
      expect(server.requests).toHaveLength(0);
    }),
  );

  it.live("accepts omitted token scope as the requested scope, as OAuth permits", () =>
    Effect.gen(function* () {
      const server = yield* promise(() =>
        standIn({ tokenBody: { access_token: "opaque-import-token", token_type: "Bearer" } }),
      );
      expect(yield* credentials(origin, server)).toEqual({
        authorization: "Bearer opaque-import-token",
      });
      yield* promise(server.assertClosed);
    }),
  );
});
