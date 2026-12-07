// Browser sign-in to a hosted rotta server: OAuth with PKCE through the
// server's authorization server. The MCP SDK owns discovery, registration,
// PKCE and token exchange, called through `Effect.tryPromise`; this module
// owns the one-run loopback callback. `rotta push` and `rotta pull` use the
// token for the run and never store it; `rotta login` stores it with what
// refreshing it needs (credentials.ts).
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
import { Data, Deferred, Effect, type Scope } from "effect";
import { ChildProcess, type ChildProcessSpawner } from "effect/process";
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { openCommand } from "./openCommand.ts";

/** A sign-in that failed, refused or timed out; `cause` holds what failed under it. */
export class SignInError extends Data.TaggedError("SignInError")<{
  readonly message: string;
  readonly cause?: unknown;
}> {}

const toSignInError = (error: unknown): SignInError =>
  error instanceof SignInError
    ? error
    : new SignInError({
        message: error instanceof Error ? error.message || error.name : String(error),
        cause: error,
      });

export interface SignInOptions {
  readonly fetchFn?: FetchLike | undefined;
  /** Register for a refresh token too, for a sign-in that's stored. */
  readonly refresh?: boolean | undefined;
  /** Opens the sign-in page. Default: the platform's browser opener (`openCommand`). */
  readonly openBrowser?: ((url: URL) => Effect.Effect<void, unknown>) | undefined;
  /** How long the whole sign-in may take, in milliseconds. Default: 5 minutes. */
  readonly timeoutMs?: number | undefined;
}

/** `value` as a URL, thrown out unless it's a safe https URL. For the SDK's fetch, which throws. */
const secureUrl = (value: string | URL): URL => {
  const url = new URL(value);
  if (url.protocol !== "https:" || url.username || url.password || url.hash) {
    throw new Error(
      `${url} isn't a safe https URL; a hosted rotta server is reached only over https`,
    );
  }
  return url;
};

const secure = (value: string | URL): Effect.Effect<URL, SignInError> =>
  Effect.try({ try: () => secureUrl(value), catch: toSignInError });

/** Fails unless URLs `a` and `b` are the same, as parsed. */
const sameUrl = (a: string, b: string, message: string): Effect.Effect<void, SignInError> =>
  Effect.try({ try: () => new URL(a).href === new URL(b).href, catch: toSignInError }).pipe(
    Effect.flatMap((same) => check(same, message)),
  );

/** Fails unless `condition` holds. */
const check = (condition: unknown, message: string): Effect.Effect<void, SignInError> =>
  condition ? Effect.void : Effect.fail(new SignInError({ message }));

/**
 * Opens `url` in the browser, through the platform's opener, which keeps
 * running on its own once started. A browser that can't be opened leaves the
 * URL printed for the person to visit.
 */
const openBrowser = (url: URL) =>
  Effect.gen(function* () {
    yield* Effect.sync(() => process.stderr.write(`Sign in to the hosted rotta server: ${url}\n`));
    const [command, ...args] = openCommand(url.href);
    yield* Effect.scoped(
      Effect.gen(function* () {
        const opener = yield* ChildProcess.make(command, args, {
          detached: true,
          stdin: "ignore",
          stdout: "ignore",
          stderr: "ignore",
        });
        // Unreferenced, it outlives the scope and doesn't keep the CLI running.
        yield* opener.unref;
      }),
    ).pipe(
      Effect.catch(() =>
        Effect.sync(() =>
          process.stderr.write("Couldn't open a browser; visit the sign-in URL above.\n"),
        ),
      ),
    );
  });

/** The loopback listener the authorization server redirects the browser to. */
interface Receiver {
  readonly redirectUri: string;
  /** The authorization code, once the one callback arrives. */
  readonly code: Effect.Effect<string, SignInError>;
}

/** Listens on loopback for one sign-in callback until the scope closes. */
const callback = (
  state: string,
  issuer: string,
  requireIssuer: boolean,
): Effect.Effect<Receiver, SignInError, Scope.Scope> =>
  Effect.gen(function* () {
    const code = yield* Deferred.make<string, SignInError>();
    let redirectUri = "";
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
      let error: string | undefined;
      if (params.getAll("state").length !== 1 || params.get("state") !== state) {
        error = "sign-in callback state didn't match";
      } else if (
        (requireIssuer || params.has("iss")) &&
        (params.getAll("iss").length !== 1 || params.get("iss") !== issuer)
      ) {
        error = "sign-in callback issuer didn't match";
      } else if (params.has("error")) {
        error = `sign-in refused: ${params.get("error")}`;
      } else if (params.getAll("code").length !== 1 || !params.get("code")) {
        error = "sign-in callback didn't include an authorization code";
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
      Deferred.doneUnsafe(
        code,
        error
          ? Effect.fail(new SignInError({ message: error }))
          : Effect.succeed(params.get("code")!),
      );
    });
    yield* Effect.acquireRelease(
      Effect.tryPromise({
        try: () =>
          new Promise<void>((resolve, reject) => {
            server.once("error", reject);
            server.listen(0, "127.0.0.1", resolve);
          }),
        catch: toSignInError,
      }),
      () =>
        Effect.promise(
          () =>
            new Promise<void>((resolve) => {
              server.close(() => resolve());
              server.closeAllConnections();
            }),
        ),
    );
    const address = server.address();
    if (address === null || typeof address === "string") {
      return yield* new SignInError({ message: "no callback address" });
    }
    redirectUri = `http://127.0.0.1:${address.port}/callback`;
    return { redirectUri, code: Deferred.await(code) };
  });

/**
 * The headers that sign a request to the hosted rotta server at `origin` in: none
 * for a loopback server (`cf dev`), which takes every loopback request as its
 * development user; otherwise a bearer token from a browser sign-in through
 * the server's OAuth server. Refuses a server that isn't https before any
 * request.
 */
export const credentials = (
  origin: string,
  options: SignInOptions = {},
): Effect.Effect<Record<string, string>, SignInError, ChildProcessSpawner.ChildProcessSpawner> =>
  Effect.gen(function* () {
    const url = yield* Effect.try({ try: () => new URL(origin), catch: toSignInError });
    if (isLoopbackHost(url.host)) return {};
    const { tokens } = yield* signIn(origin, options);
    return { authorization: `Bearer ${tokens.access_token}` };
  });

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
 * Refuses a server that isn't https before any request. Interrupting it, or
 * reaching its timeout, stops its requests and closes its listener.
 */
export const signIn = (
  origin: string,
  options: SignInOptions = {},
): Effect.Effect<SignedIn, SignInError, ChildProcessSpawner.ChildProcessSpawner> => {
  const timeoutMs = options.timeoutMs ?? 300_000;
  return Effect.scoped(
    Effect.gen(function* () {
      const url = yield* secure(origin);
      const baseFetch = options.fetchFn ?? fetch;
      /** A request the SDK makes: https only, never redirected, given up on when interrupted. */
      const fetchWith =
        (signal: AbortSignal): FetchLike =>
        (input, init) => {
          secureUrl(input);
          return baseFetch(input, { ...init, signal, redirect: "manual" });
        };
      /** A call to the SDK with the request function it should use. */
      const sdk = <A>(call: (fetchFn: FetchLike) => Promise<A>) =>
        Effect.tryPromise({ try: (signal) => call(fetchWith(signal)), catch: toSignInError });
      // The SDK takes a request that fails outright for a browser's CORS refusal
      // and reports the server as having no OAuth metadata. From a terminal it's a
      // server that didn't answer, so say that, with why.
      let unanswered: unknown;
      const { resource, scope } = yield* sdk(async (fetchFn) => {
        const discovering: FetchLike = (input, init) =>
          fetchFn(input, init).catch((error: unknown) => {
            if (error instanceof TypeError) unanswered ??= error;
            throw error;
          });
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
        const resource = await discoverOAuthProtectedResourceMetadata(
          origin,
          challenge,
          discovering,
        );
        return { resource, scope: challenge.scope };
      }).pipe(
        Effect.mapError((error) =>
          unanswered === undefined
            ? error
            : new SignInError({ message: "the server didn't answer", cause: unanswered }),
        ),
      );
      // Preserve the advertised audience string when sending it to the issuer.
      yield* sameUrl(resource.resource, url.origin, "OAuth resource isn't the server origin");
      const issuer = resource.authorization_servers?.[0];
      if (!issuer) {
        return yield* new SignInError({
          message: "OAuth resource metadata didn't name an authorization server",
        });
      }
      yield* secure(issuer);
      const metadata = yield* sdk((fetchFn) =>
        discoverAuthorizationServerMetadata(issuer, { fetchFn }),
      );
      if (!metadata) {
        return yield* new SignInError({ message: "authorization server metadata wasn't found" });
      }
      yield* sameUrl(metadata.issuer, issuer, "authorization server metadata issuer didn't match");
      yield* secure(metadata.authorization_endpoint);
      if (!metadata.token_endpoint) {
        return yield* new SignInError({ message: "authorization server has no token endpoint" });
      }
      yield* secure(metadata.token_endpoint);
      if (!metadata.registration_endpoint) {
        return yield* new SignInError({
          message: "authorization server has no dynamic client registration",
        });
      }
      yield* secure(metadata.registration_endpoint);
      yield* check(
        metadata.code_challenge_methods_supported?.includes("S256"),
        "authorization server doesn't support PKCE S256",
      );
      const scopes = scope?.trim().split(/\s+/).filter(Boolean) ?? [];
      const supported = metadata.scopes_supported;
      yield* check(
        !supported || scopes.every((item) => supported.includes(item)),
        "authorization server doesn't support the requested OAuth scopes",
      );
      const scopeOptions = scopes.length === 0 ? {} : { scope: scopes.join(" ") };
      const state = yield* Effect.sync(() => randomBytes(32).toString("base64url"));
      // Listens until the sign-in ends, however it ends.
      const receiver = yield* callback(
        state,
        metadata.issuer,
        "authorization_response_iss_parameter_supported" in metadata &&
          metadata.authorization_response_iss_parameter_supported === true,
      );
      const clientInformation = yield* sdk((fetchFn) =>
        registerClient(issuer, {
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
        }),
      );
      const { authorizationUrl, codeVerifier } = yield* sdk(() =>
        startAuthorization(issuer, {
          metadata,
          clientInformation,
          redirectUrl: receiver.redirectUri,
          state,
          ...scopeOptions,
          resource: resource.resource,
        }),
      );
      yield* (options.openBrowser ?? openBrowser)(authorizationUrl).pipe(
        Effect.mapError(toSignInError),
      );
      const authorizationCode = yield* receiver.code;
      const tokens = yield* sdk((fetchFn) =>
        exchangeAuthorization(issuer, {
          metadata,
          clientInformation,
          authorizationCode,
          codeVerifier,
          redirectUri: receiver.redirectUri,
          resource: resource.resource,
          fetchFn,
        }),
      );
      yield* check(
        tokens.access_token && tokens.token_type.toLowerCase() === "bearer",
        "authorization server didn't return a bearer access token",
      );
      const granted = tokens.scope?.split(/\s+/);
      yield* check(
        !granted || scopes.every((item) => granted.includes(item)),
        "sign-in didn't grant the requested OAuth scopes",
      );
      return {
        tokens,
        clientId: clientInformation.client_id,
        issuer,
        metadata,
        resource: resource.resource,
      };
    }),
  ).pipe(
    Effect.timeoutOrElse({
      duration: timeoutMs,
      orElse: () =>
        Effect.fail(
          new SignInError({
            message: `the sign-in reached its timeout: it didn't finish within ${timeoutMs / 1000} seconds`,
          }),
        ),
    }),
  );
};
