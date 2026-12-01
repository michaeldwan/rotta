import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { HttpServerRequest, HttpServerResponse } from "effect/http";
import { noAuth, type AuthMiddleware } from "../src/index.ts";

const request = HttpServerRequest.fromWeb(
  new Request("https://things.example.test/mcp", { headers: { "X-Things-User": "client" } }),
);

describe("auth middleware", () => {
  it.effect("can use a host's context, declare bindings, and answer a request itself", () =>
    Effect.gen(function* () {
      const response = HttpServerResponse.empty({ status: 401 });
      const auth: AuthMiddleware<{ readonly user?: string }, { readonly IDENTITY: string }> = {
        bindings: { IDENTITY: "deployment-identity" },
        authenticate: (_, { user }) => Effect.succeed(user === undefined ? { response } : { user }),
      };

      assert.deepStrictEqual(auth.bindings, { IDENTITY: "deployment-identity" });
      assert.deepStrictEqual(yield* auth.authenticate(request, { user: "verified" }), {
        user: "verified",
      });
      assert.deepStrictEqual(yield* auth.authenticate(request, {}), { response });
    }),
  );

  it.effect("noAuth uses the configured user regardless of the request or host context", () =>
    Effect.gen(function* () {
      const auth = noAuth({ user: "ann" });

      assert.isTrue(auth.allowsAnonymous);
      assert.isUndefined(auth.bindings);
      assert.deepStrictEqual(yield* auth.authenticate(request, undefined), { user: "ann" });
      assert.deepStrictEqual(yield* auth.authenticate(request, { user: "host" }), { user: "ann" });
    }),
  );
});
