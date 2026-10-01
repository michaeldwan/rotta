import { Clock, Effect } from "effect";
import type { EdgeType, Status, ThingType } from "../tools/inputs.ts";
import type { ThingId } from "../ThingId.ts";

// The rows the operations read and return, in the JSON shape a result carries
// before projection. A field Go's output omitted when empty is optional here
// and left out, never set to undefined.

/** Why a thing reads blocked, or, for open_descendant, what a reviewable plan still has open. */
export interface FrontierReason {
  readonly type: string;
  /** The thing responsible; for goal_unapproved, the goal's number within the thing. */
  readonly thing_id: number;
}

/** The thing at the other end of an edge, with the edge's last write. */
export interface EdgeRef {
  readonly id: ThingId;
  readonly title: string;
  readonly status: Status;
  readonly updated_at?: string;
  readonly updated_by?: string;
}

/** A thing's edges by direction, then type. */
export interface EdgesByDirection {
  outgoing?: Record<string, Array<EdgeRef>>;
  incoming?: Record<string, Array<EdgeRef>>;
}

/** A live goal with its derived review state, from goals_current. */
export interface GoalRecord {
  readonly id: number;
  readonly thing_id: ThingId;
  readonly outcome: string;
  readonly verification: string;
  readonly position: number;
  readonly created_at: string;
  readonly created_by?: string;
  readonly updated_at?: string;
  readonly updated_by?: string;
  readonly verdict?: string;
  readonly state: string;
  readonly description?: string;
  readonly stamped_at?: string;
  readonly stamp_actor?: string;
}

/** A thing as reads and mutations return it, before projection. */
export interface ThingRecord {
  readonly id: ThingId;
  readonly title: string;
  readonly body: string;
  readonly type: ThingType;
  readonly status: Status;
  frontier?: string;
  frontier_reasons?: Array<FrontierReason>;
  claimed?: true;
  stale?: true;
  readonly subtype?: string;
  readonly created_at: string;
  readonly updated_at: string;
  readonly created_by?: string;
  readonly updated_by?: string;
  readonly tags?: ReadonlyArray<string>;
  properties?: Record<string, unknown>;
  edges?: EdgesByDirection;
  goals?: Array<GoalRecord>;
  /** Epoch milliseconds of updated_at, for ordering; never output. */
  readonly updatedAtMs: number;
  /** Epoch milliseconds of created_at, for ordering; never output. */
  readonly createdAtMs: number;
}

/** An edge as link and unlink return it. */
export interface EdgeRecord {
  readonly source_id: ThingId;
  readonly target_id: ThingId;
  readonly type: EdgeType;
  readonly created_at: string;
  readonly created_by?: string;
  readonly updated_at?: string;
  readonly updated_by?: string;
}

/** A comment as comment returns it. */
export interface CommentRecord {
  readonly id: number;
  readonly thing_id: ThingId;
  readonly title?: string;
  readonly body: string;
  readonly created_at: string;
  readonly created_by?: string;
  readonly updated_at?: string;
  readonly updated_by?: string;
  readonly from_status?: Status;
  readonly to_status?: Status;
}

/** A thing named in a mutation's effects: enough to act on without another read. */
export interface ThingRef {
  readonly id: ThingId;
  readonly title: string;
  readonly status: Status;
  readonly type: ThingType;
}

/** One secondary effect of a mutation. */
export interface EffectRecord {
  readonly relation:
    | "reparented_note"
    | "removed_parent"
    | "cascaded_descendant"
    | "preserved_boundary";
  readonly record:
    | ThingRef
    | (ThingRef & {
        readonly removed_parents: ReadonlyArray<ThingId>;
        readonly linked_to?: ThingId;
      });
}

/** What a thing mutation returns: the thing and the write's effects. */
export interface ThingResult {
  readonly thing: ThingRecord;
  readonly effects: ReadonlyArray<EffectRecord>;
}

/** Renders epoch milliseconds as an ISO 8601 UTC timestamp; 0 is the empty value. */
export const formatMs = (ms: number): string => (ms === 0 ? "" : new Date(ms).toISOString());

/** The current time in epoch milliseconds, from the Effect Clock. */
export const now: Effect.Effect<number> = Clock.currentTimeMillis;

/**
 * Drops each key whose value is empty, matching Go's omitempty. Pass only the
 * fields Go tags omitempty: a field Go always writes stays, even when empty.
 */
export const omitEmpty = <T extends object>(target: T): Partial<T> => {
  for (const [key, value] of Object.entries(target)) {
    if (
      value === undefined ||
      value === null ||
      value === "" ||
      value === false ||
      (Array.isArray(value) && value.length === 0)
    ) {
      delete (target as Record<string, unknown>)[key];
    }
  }
  return target;
};

/** A thing record as plain JSON, without the fields that are only for ordering. */
export const thingJson = (thing: ThingRecord): Record<string, unknown> => {
  const { updatedAtMs: _updated, createdAtMs: _created, ...json } = thing;
  return json;
};

/** A thing result as plain JSON: the thing plus its effects. */
export const thingResultJson = (result: ThingResult): Record<string, unknown> => {
  const json = thingJson(result.thing);
  return result.effects.length > 0 ? { ...json, effects: result.effects } : json;
};
