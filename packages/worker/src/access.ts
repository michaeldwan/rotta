import type { AuthMiddleware } from "@things/server";
import { Effect } from "effect";
import { HttpServerResponse } from "effect/http";

/** Access populates this context when it authenticates a request to the Worker. */
export interface AccessContext {
  readonly access?: {
    getIdentity(): Promise<{ readonly email?: unknown } | undefined>;
  };
}

const denied = {
  response: HttpServerResponse.jsonUnsafe(
    { code: "unauthorized", error: "sign in through Cloudflare Access" },
    { status: 401, headers: { "cache-control": "no-store" } },
  ),
};

/** Use only the identity verified by Cloudflare Access. */
export const access = (): AuthMiddleware<AccessContext> => ({
  authenticate: (_request, context) =>
    Effect.gen(function* () {
      const access = context.access;
      if (access === undefined) return denied;
      const identity = yield* Effect.tryPromise(() => access.getIdentity()).pipe(
        Effect.orElseSucceed(() => undefined),
      );
      const email = identity?.email;
      return typeof email === "string" && email.trim() !== ""
        ? { user: email.trim().toLowerCase() }
        : denied;
    }),
});
