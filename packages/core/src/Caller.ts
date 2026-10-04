import { Context } from "effect";
import type { Actor } from "./Actor.ts";

/**
 * Who is making the current request. The host provides it per request, with
 * whichever parts it knows. Every write records `actor` as its `created_by`
 * and `updated_by` (and `deleted_by`, a claim's `claimed_by`, a goal stamp's
 * actor): a row of the actors table per distinct combination of parts, or
 * none when no part is set.
 */
export class Caller extends Context.Service<
  Caller,
  {
    /** The write's parts. */
    readonly actor: Actor;
  }
>()("@things/core/Caller") {}
