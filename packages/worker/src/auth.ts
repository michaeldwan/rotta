import {
  AuthorizationError,
  CimdFetchError,
  authorizationErrorRedirect,
  type AuthRequest,
  type OAuthHelpers,
} from "@cloudflare/workers-oauth-provider";
import { isLoopbackHost } from "@things/server";
import type { Env } from "./env.ts";

export const thirtyDays = 30 * 24 * 60 * 60;
const sessionCookie = "__Host-things-session";
const loginPrefix = "__Host-things-login-";
const encoder = new TextEncoder();
const escape = (value: string) => value.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);
const base64url = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
const decode = (value: string) =>
  Uint8Array.from(atob(value.replaceAll("-", "+").replaceAll("_", "/")), (char) =>
    char.charCodeAt(0),
  );
const cookie = (request: Request, name: string) =>
  request.headers
    .get("cookie")
    ?.split(";")
    .map((part) => part.trim())
    .find((part) => part.startsWith(`${name}=`))
    ?.slice(name.length + 1);
const setCookie = (headers: Headers, name: string, value: string, age: number) =>
  headers.append(
    "Set-Cookie",
    `${name}=${value}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${age}`,
  );

const signingKey = (env: Env) => {
  if (env.COOKIE_SECRET.length < 32) throw new Error("COOKIE_SECRET needs at least 32 characters");
  return crypto.subtle.importKey(
    "raw",
    encoder.encode(env.COOKIE_SECRET),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );
};

interface CookieValue {
  readonly purpose: string;
  readonly origin: string;
  readonly expires: number;
  readonly email?: string;
  readonly returnTo?: string;
  readonly verifier?: string;
}

const sign = async (request: Request, env: Env, value: Omit<CookieValue, "origin">) => {
  const payload = base64url(
    encoder.encode(JSON.stringify({ ...value, origin: new URL(request.url).origin })),
  );
  const signature = await crypto.subtle.sign(
    "HMAC",
    await signingKey(env),
    encoder.encode(payload),
  );
  return `${payload}.${base64url(new Uint8Array(signature))}`;
};

const readCookie = async (
  request: Request,
  env: Env,
  name: string,
  purpose: string,
): Promise<CookieValue | undefined> => {
  const token = cookie(request, name);
  if (!token) return undefined;
  try {
    const parts = token.split(".");
    if (parts.length !== 2) return undefined;
    if (
      !(await crypto.subtle.verify(
        "HMAC",
        await signingKey(env),
        decode(parts[1]!),
        encoder.encode(parts[0]!),
      ))
    )
      return undefined;
    const value = JSON.parse(new TextDecoder().decode(decode(parts[0]!))) as CookieValue;
    if (
      value.purpose !== purpose ||
      value.origin !== new URL(request.url).origin ||
      !Number.isFinite(value.expires) ||
      value.expires <= Date.now()
    )
      return undefined;
    return value;
  } catch {
    return undefined;
  }
};

/** Local requests impersonate DEV_EMAIL only without a deployed GitHub client ID. */
export const devEmail = (
  request: Request,
  env: Pick<Env, "DEV_EMAIL" | "GITHUB_CLIENT_ID">,
): string | undefined => {
  if (!env.DEV_EMAIL || env.GITHUB_CLIENT_ID) return undefined;
  return isLoopbackHost(new URL(request.url).host) ? env.DEV_EMAIL : undefined;
};

export const personName = (email: string, env: Pick<Env, "PEOPLE">): string | undefined => {
  const names = JSON.parse(env.PEOPLE ?? "{}") as Record<string, string>;
  return Object.entries(names).find(
    ([address]) => address.toLowerCase() === email.toLowerCase(),
  )?.[1];
};

export const sessionEmail = async (request: Request, env: Env) => {
  const value = await readCookie(request, env, sessionCookie, "session");
  return typeof value?.email === "string" ? value.email : undefined;
};

export const renewSession = async (request: Request, env: Env, headers: Headers, email: string) => {
  setCookie(
    headers,
    sessionCookie,
    await sign(request, env, {
      purpose: "session",
      email,
      expires: Date.now() + thirtyDays * 1000,
    }),
    thirtyDays,
  );
};

const page = (message: string, status: number, headers = new Headers()) => {
  headers.set("Content-Type", "text/html; charset=utf-8");
  headers.set("Cache-Control", "no-store");
  headers.set(
    "Content-Security-Policy",
    "default-src 'none'; form-action 'self'; frame-ancestors 'none'",
  );
  headers.set("X-Frame-Options", "DENY");
  return new Response(
    `<!doctype html><meta charset="utf-8"><title>things sign-in</title>${message}`,
    { status, headers },
  );
};
const redirect = (headers: Headers, location: string) => {
  headers.set("Location", location);
  headers.set("Cache-Control", "no-store");
  return new Response(null, { status: 302, headers });
};

const s256 = async (verifier: string) =>
  base64url(new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(verifier))));
const callbackUrl = (request: Request, env: Env) =>
  `${env.OAUTH_ORIGIN || new URL(request.url).origin}/_/auth/github/callback`;
const githubUrl = async (request: Request, env: Env, state: string, verifier: string) => {
  const url = new URL("https://github.com/login/oauth/authorize");
  url.search = new URLSearchParams({
    client_id: env.GITHUB_CLIENT_ID!,
    redirect_uri: callbackUrl(request, env),
    scope: "user:email",
    state,
    code_challenge: await s256(verifier),
    code_challenge_method: "S256",
  }).toString();
  return url.href;
};

/** A browser login keeps its return path and PKCE verifier in a signed, short-lived cookie. */
export const browserSignIn = async (request: Request, env: Env) => {
  const state = crypto.randomUUID();
  const verifier = crypto.randomUUID() + crypto.randomUUID();
  const url = new URL(request.url);
  const headers = new Headers();
  setCookie(
    headers,
    `${loginPrefix}${state}`,
    await sign(request, env, {
      purpose: "login",
      expires: Date.now() + 600_000,
      returnTo: url.pathname + url.search,
      verifier,
    }),
    600,
  );
  return redirect(headers, await githubUrl(request, env, state, verifier));
};

const upstreamSignIn = async (
  request: Request,
  env: Env,
  oauth: OAuthHelpers,
  original: AuthRequest,
) => {
  const verifier = crypto.randomUUID() + crypto.randomUUID();
  const upstream = await oauth.beginUpstream(original, { data: { verifier } });
  return redirect(upstream.headers, await githubUrl(request, env, upstream.state, verifier));
};

/** A client callback on the user's own machine: the only kind this server sends a code to. */
export const isLocalCallback = (uri: unknown): boolean => {
  if (typeof uri !== "string" || !URL.canParse(uri)) return false;
  const url = new URL(uri);
  return (url.protocol === "http:" || url.protocol === "https:") && isLoopbackHost(url.host);
};

const authorize = async (request: Request, env: Env, oauth: OAuthHelpers) => {
  if (request.method !== "GET") return new Response(null, { status: 405 });
  const parsed = await oauth.parseAuthRequest(request);
  // Anyone can register a client, and GitHub re-approves this server's one
  // OAuth app silently, so a remote callback could collect a person's code
  // without a click. Refusing every remote callback is what lets sign-in skip
  // the per-client consent page MCP's guidance asks for. A local process can
  // still get a code unprompted; it already runs as the user.
  if (!isLocalCallback(parsed.redirectUri)) {
    const uri = parsed.redirectUri;
    const host = (URL.canParse(uri) && new URL(uri).host) || uri;
    // Rendered here, never redirected: the callback is the thing not trusted.
    return page(
      `<h1>This app can't sign in here.</h1><p>This server signs in only apps on your own computer. This one asked to send access to <strong>${escape(host)}</strong>.</p>`,
      400,
    );
  }
  // OAuth permits a server default when scope is omitted.
  const original = new URL(request.url).searchParams.has("scope")
    ? parsed
    : { ...parsed, scope: ["things"] };
  return upstreamSignIn(request, env, oauth, original);
};

const githubEmails = async (request: Request, env: Env, verifier: string): Promise<string[]> => {
  const code = new URL(request.url).searchParams.get("code");
  if (!code)
    throw new AuthorizationError("access_denied", {
      description: "GitHub didn't return an authorization code",
    });
  const response = await fetch("https://github.com/login/oauth/access_token", {
    method: "POST",
    headers: { accept: "application/json", "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: env.GITHUB_CLIENT_ID!,
      client_secret: env.GITHUB_CLIENT_SECRET,
      redirect_uri: callbackUrl(request, env),
      code,
      code_verifier: verifier,
    }),
  });
  if (!response.ok) throw new Error(`GitHub token exchange: HTTP ${response.status}`);
  const token = (await response.json()) as { access_token?: string };
  if (!token.access_token)
    throw new AuthorizationError("access_denied", { description: "GitHub sign-in failed" });
  const emails: string[] = [];
  // Fetch every page: a person's matching address needn't be among the first 100.
  for (let pageNumber = 1; ; pageNumber++) {
    const result = await fetch(
      `https://api.github.com/user/emails?per_page=100&page=${pageNumber}`,
      {
        headers: {
          authorization: `Bearer ${token.access_token}`,
          accept: "application/vnd.github+json",
          "user-agent": "things",
          "x-github-api-version": "2022-11-28",
        },
      },
    );
    if (!result.ok) throw new Error(`GitHub emails: HTTP ${result.status}`);
    const rows = (await result.json()) as Array<{ email: string; verified: boolean }>;
    emails.push(
      ...rows
        .filter((row) => row.verified === true && typeof row.email === "string")
        .map((row) => row.email),
    );
    if (rows.length < 100) break;
  }
  return emails;
};

const callback = async (request: Request, env: Env, oauth: OAuthHelpers) => {
  const state = new URL(request.url).searchParams.get("state") ?? "";
  const login = await readCookie(request, env, `${loginPrefix}${state}`, "login");
  let original: AuthRequest | undefined;
  let headers: Headers;
  let verifier: string;
  if (login && typeof login.verifier === "string") {
    headers = new Headers();
    setCookie(headers, `${loginPrefix}${state}`, "", 0);
    verifier = login.verifier;
  } else {
    const upstream = await oauth.finishUpstream<{ verifier: string }>(request);
    original = upstream.request;
    headers = upstream.headers;
    verifier = upstream.data.verifier;
  }
  if (new URL(request.url).searchParams.has("error")) {
    return original
      ? redirect(headers, authorizationErrorRedirect(original, "access_denied"))
      : page("<h1>GitHub sign-in was declined.</h1>", 403, headers);
  }
  const emails = await githubEmails(request, env, verifier);
  const email = emails.find((address) => personName(address, env) !== undefined);
  if (email === undefined)
    return page(
      `<h1>You're not one of this server's people.</h1><p>GitHub verified: ${emails.map(escape).join(", ") || "no email addresses"}.</p>`,
      403,
      headers,
    );
  await renewSession(request, env, headers, email);
  if (original) {
    const { redirectTo } = await oauth.completeAuthorization({
      request: original,
      userId: personName(email, env)!,
      metadata: {},
      scope: original.scope,
      props: { email },
    });
    return redirect(headers, redirectTo);
  }
  const returnTo = login?.returnTo;
  // Only an origin-relative path may leave a browser sign-in.
  return redirect(
    headers,
    typeof returnTo === "string" && returnTo.startsWith("/") && !returnTo.startsWith("//")
      ? returnTo
      : "/",
  );
};

export const authRoute = async (
  request: Request,
  env: Env,
  oauth: OAuthHelpers,
): Promise<Response | undefined> => {
  try {
    const path = new URL(request.url).pathname;
    if (path === "/authorize") return await authorize(request, env, oauth);
    if (path === "/_/auth/github/callback") return await callback(request, env, oauth);
    return undefined;
  } catch (error) {
    if (error instanceof AuthorizationError && error.redirectTo)
      return Response.redirect(error.redirectTo, 302);
    if (error instanceof AuthorizationError || error instanceof CimdFetchError)
      return page(
        `<h1>Sign-in couldn't finish.</h1><p>${escape(error instanceof AuthorizationError ? error.description : "This app couldn't be verified.")}</p>`,
        400,
      );
    throw error;
  }
};
