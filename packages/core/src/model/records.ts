import type { Actor } from "../Actor.ts";
import { Clock, Effect } from "effect";
import type { EdgeType, Frontier, Status, ThingType, Verdict } from "../tools/inputs.ts";
import type { EffectEntry, FrontierReasonType, GoalState } from "../tools/outputs.ts";
import type { ThingId } from "../ThingId.ts";

// The rows the operations read and return, in the JSON shape a result carries
// before projection. Empty optional fields are left out, never set to undefined.

/** Why a thing reads blocked, or, for open_descendant, what a reviewable plan still has open. */
export interface FrontierReason {
  readonly type: FrontierReasonType;
  /** The thing responsible; for goal_unapproved, the goal's number within the thing. */
  readonly thing_id: number;
}

/** The thing at the other end of an edge, with the edge's last write. */
export interface EdgeRef {
  readonly id: ThingId;
  readonly title: string;
  readonly status: Status;
  /** Its current summary, else null; set only by a read that sends it (attachEdgeSummaries). */
  summary?: string | null;
  readonly updated_at?: string;
  readonly updated_by?: Actor;
}

/** A thing's edges by direction, then type. */
export interface EdgesByDirection {
  outgoing?: Partial<Record<EdgeType, Array<EdgeRef>>>;
  incoming?: Partial<Record<EdgeType, Array<EdgeRef>>>;
}

/** A live goal with its derived review state, from goals_current. */
export interface GoalRecord {
  readonly id: number;
  readonly thing_id: ThingId;
  readonly outcome: string;
  readonly verification: string;
  readonly position: number;
  readonly created_at: string;
  readonly created_by?: Actor;
  readonly updated_at?: string;
  readonly updated_by?: Actor;
  readonly verdict?: Verdict;
  readonly state: GoalState;
  readonly description?: string;
  readonly stamped_at?: string;
  readonly stamp_actor?: Actor;
}

/** The live claim on a thing: who took it, when, and when it expires unless renewed. */
export interface ClaimRecord {
  readonly claimed_by?: Actor;
  readonly claimed_at: string;
  readonly expires_at: string;
  /** Set when the read was given the token that holds it. */
  readonly yours?: true;
}

/** A thing as reads and mutations return it, before projection. */
export interface ThingRecord {
  readonly id: ThingId;
  readonly title: string;
  readonly body: string;
  readonly type: ThingType;
  readonly status: Status;
  frontier?: Frontier;
  frontier_reasons?: Array<FrontierReason>;
  claimed?: true;
  claim?: ClaimRecord;
  stale?: true;
  readonly subtype?: string;
  readonly created_at: string;
  readonly updated_at: string;
  readonly created_by?: Actor;
  readonly updated_by?: Actor;
  readonly tags?: ReadonlyArray<string>;
  properties?: Record<string, unknown>;
  edges?: EdgesByDirection;
  goals?: Array<GoalRecord>;
  /** The thing's child_of parents, oldest first. */
  parent_ids?: Array<ThingId>;
  /** Its current summary, else null; set only by a read that sends it. */
  summary?: string | null;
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
  readonly created_by?: Actor;
  readonly updated_at?: string;
  readonly updated_by?: Actor;
}

/** A comment as comment returns it. */
export interface CommentRecord {
  readonly id: number;
  readonly thing_id: ThingId;
  readonly title?: string;
  readonly body: string;
  readonly created_at: string;
  readonly created_by?: Actor;
  readonly updated_at?: string;
  readonly updated_by?: Actor;
  /**
   * The status change the comment narrates. A string, not Status: historical
   * comments can name statuses outside the current set.
   */
  readonly from_status?: string;
  readonly to_status?: string;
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
  readonly relation: EffectEntry["relation"];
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
 * Drops empty optional fields. Pass only optional fields: required fields
 * must stay, even when empty.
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

/** A thing record as its JSON, without the fields that are only for ordering. */
export type ThingJson = Omit<ThingRecord, "updatedAtMs" | "createdAtMs">;

/** A thing record as plain JSON, without the fields that are only for ordering. */
export const thingJson = (thing: ThingRecord): ThingJson => {
  const { updatedAtMs: _updated, createdAtMs: _created, ...json } = thing;
  return json;
};

/** A thing result as plain JSON: the thing plus its effects. */
export const thingResultJson = (
  result: ThingResult,
): ThingJson & { readonly effects?: ReadonlyArray<EffectRecord> } => {
  const json = thingJson(result.thing);
  return result.effects.length > 0 ? { ...json, effects: result.effects } : json;
};
