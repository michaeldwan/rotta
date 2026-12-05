// Browser sign-in to a hosted rotta server: OAuth with PKCE through the
// server's authorization server. The MCP SDK owns discovery, registration,
// PKCE and token exchange; this module owns the one-run loopback callback.
// `rotta push` and `rotta pull` use the token for the run and never store it;
// `rotta login` stores it with what refreshing it needs (credentials.ts).
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import {
  discoverAuthorizationServerMetadata,
  discoverOAuthProtectedResourceMetadata,
  exchangeAuthorization,
  extractWWWAuthenticateParams,
  registerClient,
  startAuthorization,
} from "@modelcontextprotocol/sdk/client/auth.js";
import type {
  AuthorizationServerMetadata,
  OAuthTokens,
} from "@modelcontextprotocol/sdk/shared/auth.js";
import type { FetchLike } from "@modelcontextprotocol/sdk/shared/transport.js";
import { isLoopbackHost } from "@rotta/server";
import { openCommand } from "./openCommand.ts";

export interface SignInOptions {
  fetchFn?: FetchLike;
  /** Register for a refresh token too, for a sign-in that's stored. */
  refresh?: boolean;
  openBrowser?: (url: URL) => Promise<void>;
  signal?: AbortSignal;
  timeoutMs?: number;
}

const secureUrl = (value: string | URL): URL => {
  const url = new URL(value);
  if (url.protocol !== "https:" || url.username || url.password || url.hash) {
    throw new Error(
      `${url} isn't a safe https URL; a hosted rotta server is reached only over https`,
    );
  }
  return url;
};

const openBrowser = async (url: URL): Promise<void> => {
  process.stderr.write(`Sign in to the hosted rotta server: ${url}\n`);
  const [command, ...args] = openCommand(url.href);
  const child = spawn(command, args, { detached: true, stdio: "ignore" });
  try {
    await new Promise<void>((resolve, reject) => {
      child.once("error", reject);
      child.once("spawn", resolve);
    });
    child.unref();
  } catch {
    process.stderr.write("Couldn't open a browser; visit the sign-in URL above.\n");
  }
};

const callback = async (
  state: string,
  issuer: string,
  requireIssuer: boolean,
  signal: AbortSignal,
) => {
  signal.throwIfAborted();
  const code = Promise.withResolvers<string>();
  // Discovery or browser launch can fail before the caller awaits the callback.
  void code.promise.catch(() => {});
  const abort = () => code.reject(signal.reason);
  signal.addEventListener("abort", abort, { once: true });
  let redirectUri: string;
  let completed = false;
  const server = createServer((request, response) => {
    let url: URL;
    try {
      url = new URL(request.url ?? "/", redirectUri);
    } catch {
      response.writeHead(400).end();
      return;
    }
    if (
      url.origin !== new URL(redirectUri).origin ||
      url.pathname !== "/callback" ||
      request.headers.host !== new URL(redirectUri).host
    ) {
      response.writeHead(404).end();
      return;
    }
    if (request.method !== "GET") {
      response.writeHead(405, { Allow: "GET" }).end();
      return;
    }
    if (completed) {
      response.writeHead(409).end("Sign-in callback already received.");
      return;
    }
    completed = true;
    const params = url.searchParams;
    let error: Error | undefined;
    if (params.getAll("state").length !== 1 || params.get("state") !== state) {
      error = new Error("sign-in callback state didn't match");
    } else if (
      (requireIssuer || params.has("iss")) &&
      (params.getAll("iss").length !== 1 || params.get("iss") !== issuer)
    ) {
      error = new Error("sign-in callback issuer didn't match");
    } else if (params.has("error")) {
      error = new Error(`sign-in refused: ${params.get("error")}`);
    } else if (params.getAll("code").length !== 1 || !params.get("code")) {
      error = new Error("sign-in callback didn't include an authorization code");
    }
    response.writeHead(error ? 400 : 200, {
      "content-type": "text/plain; charset=utf-8",
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
    });
    // Never echo codes, tokens or server-supplied error text to the browser.
    response.end(
      error ? "Sign-in failed. Check the terminal." : "Sign-in received. Return to the terminal.",
    );
    if (error) code.reject(error);
    else code.resolve(params.get("code")!);
  });
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("no callback address");
    redirectUri = `http://127.0.0.1:${address.port}/callback`;
    signal.throwIfAborted();
  } catch (error) {
    signal.removeEventListener("abort", abort);
    server.close();
    throw error;
  }
  return {
    redirectUri,
    code: code.promise,
    close: async () => {
      signal.removeEventListener("abort", abort);
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    },
  };
};

/**
 * The headers that sign a request to the hosted rotta server at `origin` in: none
 * for a loopback server (`cf dev`), which takes every loopback request as its
 * development user; otherwise a bearer token from a browser sign-in through
 * the server's OAuth server. Refuses a server that isn't https before any
 * request.
 */
export const credentials = async (
  origin: string,
  options: SignInOptions = {},
): Promise<Record<string, string>> => {
  if (isLoopbackHost(new URL(origin).host)) return {};
  const { tokens } = await signIn(origin, options);
  return { authorization: `Bearer ${tokens.access_token}` };
};

/** A completed sign-in: the tokens, and what refreshing them needs. */
export interface SignedIn {
  readonly tokens: OAuthTokens;
  readonly clientId: string;
  readonly issuer: string;
  readonly metadata: AuthorizationServerMetadata;
  /** The resource the tokens are for, as the server advertises it. */
  readonly resource: string;
}

/**
 * Signs in to the hosted rotta server at `origin` through the browser.
 * Refuses a server that isn't https before any request.
 */
export const signIn = async (origin: string, options: SignInOptions = {}): Promise<SignedIn> => {
  const url = secureUrl(origin);
  const signal = AbortSignal.any([
    AbortSignal.timeout(options.timeoutMs ?? 300_000),
    ...(options.signal ? [options.signal] : []),
  ]);
  const fetchFn: FetchLike = (input, init) => {
    secureUrl(input);
    return (options.fetchFn ?? fetch)(input, { ...init, signal, redirect: "manual" });
  };
  // The SDK takes a request that fails outright for a browser's CORS refusal
  // and reports the server as having no OAuth metadata. From a terminal it's a
  // server that didn't answer, so say that, with why.
  let unanswered: unknown;
  const discovering: FetchLike = (input, init) =>
    fetchFn(input, init).catch((error: unknown) => {
      if (error instanceof TypeError) unanswered ??= error;
      throw error;
    });
  const { resource, scope } = await (async () => {
    // Access advertises its metadata through a challenge on the requested path.
    // Probe the root because transfers need a grant for the whole origin.
    const response = await discovering(url, { headers: { accept: "application/json" } });
    await response.body?.cancel();
    const challenge = response.status === 401 ? extractWWWAuthenticateParams(response) : {};
    if (challenge.resourceMetadataUrl) secureUrl(challenge.resourceMetadataUrl);
    else if (
      response.status === 401 &&
      /(?:^Bearer\s+|,\s*)resource_metadata\s*=/i.test(
        response.headers.get("www-authenticate") ?? "",
      )
    ) {
      throw new Error("invalid OAuth resource metadata URL");
    }
    const resource = await discoverOAuthProtectedResourceMetadata(origin, challenge, discovering);
    return { resource, scope: challenge.scope };
  })().catch((error: unknown) => {
    if (unanswered === undefined) throw error;
    throw new Error("the server didn't answer", { cause: unanswered });
  });
  // Preserve the advertised audience string when sending it to the issuer.
  if (new URL(resource.resource).href !== new URL(url.origin).href) {
    throw new Error("OAuth resource isn't the server origin");
  }
  const issuer = resource.authorization_servers?.[0];
  if (!issuer) throw new Error("OAuth resource metadata didn't name an authorization server");
  secureUrl(issuer);
  const metadata = await discoverAuthorizationServerMetadata(issuer, { fetchFn });
  if (!metadata) throw new Error("authorization server metadata wasn't found");
  if (new URL(metadata.issuer).href !== new URL(issuer).href) {
    throw new Error("authorization server metadata issuer didn't match");
  }
  secureUrl(metadata.authorization_endpoint);
  if (!metadata.token_endpoint) throw new Error("authorization server has no token endpoint");
  secureUrl(metadata.token_endpoint);
  if (!metadata.registration_endpoint)
    throw new Error("authorization server has no dynamic client registration");
  secureUrl(metadata.registration_endpoint);
  if (!metadata.code_challenge_methods_supported?.includes("S256")) {
    throw new Error("authorization server doesn't support PKCE S256");
  }
  const scopes = scope?.trim().split(/\s+/).filter(Boolean) ?? [];
  const supported = metadata.scopes_supported;
  if (supported && scopes.some((item) => !supported.includes(item))) {
    throw new Error("authorization server doesn't support the requested OAuth scopes");
  }
  const scopeOptions = scopes.length === 0 ? {} : { scope: scopes.join(" ") };
  const state = randomBytes(32).toString("base64url");
  const receiver = await callback(
    state,
    metadata.issuer,
    "authorization_response_iss_parameter_supported" in metadata &&
      metadata.authorization_response_iss_parameter_supported === true,
    signal,
  );
  try {
    const clientInformation = await registerClient(issuer, {
      metadata,
      clientMetadata: {
        client_name: "rotta CLI",
        redirect_uris: [receiver.redirectUri],
        grant_types: options.refresh
          ? ["authorization_code", "refresh_token"]
          : ["authorization_code"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      },
      ...scopeOptions,
      fetchFn,
    });
    const { authorizationUrl, codeVerifier } = await startAuthorization(issuer, {
      metadata,
      clientInformation,
      redirectUrl: receiver.redirectUri,
      state,
      ...scopeOptions,
      resource: resource.resource,
    });
    await (options.openBrowser ?? openBrowser)(authorizationUrl);
    const tokens = await exchangeAuthorization(issuer, {
      metadata,
      clientInformation,
      authorizationCode: await receiver.code,
      codeVerifier,
      redirectUri: receiver.redirectUri,
      resource: resource.resource,
      fetchFn,
    });
    if (!tokens.access_token || tokens.token_type.toLowerCase() !== "bearer") {
      throw new Error("authorization server didn't return a bearer access token");
    }
    const granted = tokens.scope?.split(/\s+/);
    if (granted && scopes.some((item) => !granted.includes(item))) {
      throw new Error("sign-in didn't grant the requested OAuth scopes");
    }
    return {
      tokens,
      clientId: clientInformation.client_id,
      issuer,
      metadata,
      resource: resource.resource,
    };
  } finally {
    await receiver.close();
  }
};
