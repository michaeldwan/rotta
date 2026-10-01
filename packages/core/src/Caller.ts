import { Context } from "effect";

/**
 * Who is making the current request. The host provides it per request: the MCP
 * host from the caller's `clientInfo`, the dashboard from the configured owner.
 * Every write records `actor` as its `created_by` / `updated_by`.
 */
export class Caller extends Context.Service<
  Caller,
  {
    /** Who the write is recorded as: `name/version` from clientInfo (`claude-code/2.1.285`). */
    readonly actor: string;
    /**
     * The client's name alone (`claude-code`), recorded as the `agent` property
     * of a thing it creates unless the call sets that property itself. Omitted,
     * nothing is recorded.
     */
    readonly agent?: string;
  }
>()("@things/core/Caller") {}
