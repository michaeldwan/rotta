// Private GitHub sign-in entrypoint for the existing deployment.
import OAuthProvider, {
  insufficientScope,
  type OAuthHelpers,
  type OAuthResourceContext,
} from "@cloudflare/workers-oauth-provider";
import {
  authRoute,
  browserSignIn,
  devEmail,
  isLocalCallback,
  personName,
  renewSession,
  sessionEmail,
  thirtyDays,
} from "./auth.ts";
import type { Env } from "./env.ts";
import { failure } from "./app.ts";
import { scheduledBackup } from "./backups.ts";
import { health, route, withRequestErrors } from "./routing.ts";

export { BackupAdmin } from "./backups.ts";
export { Directory } from "./Directory.ts";
export { Project } from "./Project.ts";

const handle = (request: Request, env: Env, email: string) => {
  const user = personName(email, env);
  return user === undefined
    ? failure(403, "forbidden", `${email} isn't one of this server's people`)
    : route(request, { user, email });
};

const browser = async (request: Request, env: Env): Promise<Response> => {
  const email = await sessionEmail(request, env);
  if (email === undefined) {
    if (request.method === "GET" && request.headers.get("upgrade")?.toLowerCase() !== "websocket")
      return browserSignIn(request, env);
    return failure(401, "unauthorized", "sign in through GitHub");
  }
  const response = await handle(request, env, email);
  if (response.status === 101) return response;
  const renewed = new Response(response.body, response);
  if (personName(email, env) !== undefined)
    await renewSession(request, env, renewed.headers, email);
  return renewed;
};

export default {
  scheduled: scheduledBackup,
  fetch: (request, env, ctx) =>
    withRequestErrors(async () => {
      const publicResponse = health(request);
      if (publicResponse !== undefined) return publicResponse;
      const url = new URL(request.url);
      const local = devEmail(request, env);
      if (local !== undefined) return handle(request, env, local);
      const origin = env.OAUTH_ORIGIN || url.origin;
      const provider = new OAuthProvider<Env & { OAUTH_PROVIDER?: OAuthHelpers }>({
        // The origin covers /mcp, /_/import and /_/export without moving a route.
        resourceMetadata: { resource: origin, authorization_servers: [origin] },
        apiRoute: ["/mcp", "/_/import", "/_/export"],
        apiHandler: {
          fetch: (req, bindings, context) => {
            const { auth, props } = context as OAuthResourceContext<{ email?: unknown }>;
            if (!auth.scope.includes("things")) return insufficientScope(auth, ["things"]);
            return typeof props?.email === "string"
              ? handle(req, bindings, props.email)
              : failure(401, "unauthorized", "no verified email in this grant");
          },
        },
        defaultHandler: {
          fetch: async (req, bindings) => {
            if (bindings.OAUTH_PROVIDER === undefined)
              throw new Error("OAuth helpers weren't initialized");
            return (
              (await authRoute(req, bindings, bindings.OAUTH_PROVIDER)) ?? browser(req, bindings)
            );
          },
        },
        authorizeEndpoint: "/authorize",
        tokenEndpoint: "/oauth/token",
        clientRegistrationEndpoint: "/oauth/register",
        // /authorize makes the same check; it also covers clients named by a metadata URL.
        clientRegistrationCallback: ({ clientMetadata }) => {
          const callbacks = clientMetadata["redirect_uris"];
          if (Array.isArray(callbacks) && callbacks.every(isLocalCallback)) return;
          return {
            code: "invalid_redirect_uri",
            description: "This server signs in only apps on the user's own computer",
          };
        },
        clientIdMetadataDocumentEnabled: true,
        scopesSupported: ["things", "offline_access"],
        requiredScopes: ["things"],
        refreshTokenIdleTTL: thirtyDays,
      });
      // Offer path-specific MCP discovery too; its canonical audience is the origin.
      const discovery =
        url.pathname === "/.well-known/oauth-protected-resource/mcp"
          ? new Request(new URL("/.well-known/oauth-protected-resource", origin), request)
          : request;
      return await provider.fetch(discovery, env, ctx);
    }),
} satisfies ExportedHandler<Env>;
