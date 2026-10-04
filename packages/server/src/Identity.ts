import { Context, type Effect } from "effect";
import type { HttpServerRequest } from "effect/http";

/**
 * Who a request is made for: the user part of its writes' actor, for MCP and
 * dashboard writes alike. The host provides it. The Node host gives every
 * request the store's owner (`config.json`'s `owner`, else `$USER`); a host
 * that identifies the person behind each request reads it from the request.
 */
export class Identity extends Context.Service<
  Identity,
  {
    /** The request's user, or undefined when the host knows none. */
    readonly user: (
      request: HttpServerRequest.HttpServerRequest,
    ) => Effect.Effect<string | undefined>;
  }
>()("@things/server/Identity") {}
