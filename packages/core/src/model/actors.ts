import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { type Actor, actorParts, normalizeActor } from "../Actor.ts";

// The actors table: one row per distinct combination of user, host, agent,
// model and session, each '' when unset. Every column that records who made a
// write (created_by, updated_by, deleted_by, a claim's claimed_by, a stamp's
// created_by) holds a row's id, or NULL for a write with no part set.

/** An actors row's id, or null for no actor. */
export type ActorId = number | null;

/**
 * The id of the actors row with exactly the actor's set parts, adding the row
 * if there is none. An actor with no part set is null and adds nothing. Run it
 * inside the write that records the id.
 */
export const recordActor = (actor: Actor) =>
  Effect.gen(function* () {
    const parts = normalizeActor(actor);
    if (parts === undefined) return null as ActorId;
    const sql = yield* SqlClient;
    const values = actorParts.map((name) => parts[name] ?? "");
    const [user, host, agent, model, session] = values;
    yield* sql`
      INSERT INTO actors (user, host, agent, model, session)
      VALUES (${user!}, ${host!}, ${agent!}, ${model!}, ${session!})
      ON CONFLICT DO NOTHING
    `;
    const [row] = yield* sql<{ readonly id: number }>`
      SELECT id FROM actors
      WHERE user = ${user!} AND host = ${host!} AND agent = ${agent!}
        AND model = ${model!} AND session = ${session!}
    `;
    return row!.id as ActorId;
  });

/**
 * A SELECT expression reading the actor `column` refers to as a JSON object of
 * its set parts, NULL when the column is NULL. Name it with `AS` and read it
 * with `readActor`.
 */
export const actorJson = (column: string) =>
  `(SELECT json_patch('{}', json_object(${actorParts
    .map((name) => `'${name}', NULLIF(actor.${name}, '')`)
    .join(", ")})) FROM actors actor WHERE actor.id = ${column})`;

/** An actorJson value as an Actor, or undefined for no actor. */
export const readActor = (json: string | null | undefined): Actor | undefined => {
  if (json === null || json === undefined) return undefined;
  const parsed = JSON.parse(json) as Actor;
  return Object.keys(parsed).length === 0 ? undefined : parsed;
};

/** `{[field]: actor}` for the actor an actorJson value reads as, else `{}`. */
export const actorField = <K extends string>(field: K, json: string | null | undefined) => {
  const actor = readActor(json);
  return (actor === undefined ? {} : { [field]: actor }) as Partial<Record<K, Actor>>;
};
