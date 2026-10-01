import { Context, Effect, Layer } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import type { ThingId } from "./ThingId.ts";

/**
 * Hands out thing ids. Each call returns the next number, and a number is never
 * handed out twice, even after the thing holding it is deleted.
 */
export class IdCounter extends Context.Service<
  IdCounter,
  {
    readonly nextThingId: Effect.Effect<ThingId, SqlError>;
  }
>()("@things/core/IdCounter") {
  /**
   * The counter kept in the project's database: the `things` row of the
   * `counters` table. Run it inside the transaction that inserts the thing, so
   * a rolled-back insert gives its number back rather than skipping it.
   */
  static readonly layer = Layer.effect(
    IdCounter,
    Effect.gen(function* () {
      const sql = yield* SqlClient;
      return IdCounter.of({
        nextThingId: Effect.map(
          sql<{ readonly value: number }>`
            UPDATE counters SET value = value + 1 WHERE name = 'things' RETURNING value
          `,
          (rows) => rows[0]!.value as ThingId,
        ),
      });
    }),
  );
}
