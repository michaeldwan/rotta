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

/** Agents the Go store recorded by bare name, with no version. */
const bareAgents = new Set(["claude-code", "codex", "opencode", "pi"]);

/**
 * The actor a text writer value from before the actors table stood for: the
 * values the TS store recorded, and the ones the Go store did, which the
 * importer brings in. Read in this order:
 *
 * - '' and `unknown`: no actor.
 * - The Go store's `$AI_AGENT` form, `claude-code_2-1-207_agent`: agent
 *   `claude-code`.
 * - An MCP `clientInfo` as `name/version` (`claude-code/2.1.289`, `curl/0`):
 *   agent `name`; the version is dropped.
 * - A bare agent name (`pi`, `codex`): that agent.
 * - The Go store's own migrations (`migration`, `migration_013`): agent.
 * - A 26-character ULID the Go store wrote: session.
 * - Anything else, such as the store owner a dashboard write recorded (`md`)
 *   or the Go store's `$USER`: user.
 */
export const legacyActor = (value: string): Actor | undefined => {
  const text = value.trim();
  if (text === "" || text === "unknown") return undefined;
  const go = /^(.+?)_\d+(?:-\d+)*_agent$/.exec(text);
  if (go !== null) return { agent: go[1]! };
  const slash = text.lastIndexOf("/");
  if (slash > 0) return { agent: text.slice(0, slash) };
  if (bareAgents.has(text) || /^migration(?:_\d+)?$/.test(text)) return { agent: text };
  if (/^[0-9a-hjkmnp-tv-z]{26}$/i.test(text)) return { session: text };
  return { user: text };
};
