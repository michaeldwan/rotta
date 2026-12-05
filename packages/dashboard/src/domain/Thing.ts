import type { ListThing } from "./Api.ts";

// What every view says about a thing: its own state and the word for it, what
// is under it, why it is blocked, and how far its work has come. The list
// rows, the thing page, the palette and the graph all read these, so they
// never disagree.
//
// A thing shows its own state. What is under it is a separate cue beside the
// badge ("1 inside needs review"), never rolled up into the thing's state.

export type { ListThing };

/** A thing's own state, as a person reads it. */
export type ThingState =
  | "reviewable"
  | "ready"
  | "claimed"
  | "blocked"
  | "note"
  | "done"
  | "canceled";

/** The word for each state, as the badge and the row say it. */
export const stateLabel: Readonly<Record<ThingState, string>> = {
  reviewable: "Needs review",
  ready: "Ready",
  claimed: "Claimed",
  blocked: "Blocked",
  note: "Note",
  done: "Done",
  canceled: "Canceled",
};

/**
 * The state colours: `you` (vermilion) for what needs a person, `agent`
 * (cobalt) for what an agent holds, `ready` (green) for what can start. Each
 * colour means only its state; every other state has none.
 */
export type Tone = "you" | "agent" | "ready";

export const stateTone: Readonly<Partial<Record<ThingState, Tone>>> = {
  reviewable: "you",
  claimed: "agent",
  ready: "ready",
};

/** The fields `thingState` reads, so a detail read's thing works as well as a list row. */
export interface StateFields {
  readonly type: ListThing["type"];
  readonly status: ListThing["status"];
  readonly frontier?: ListThing["frontier"] | undefined;
  readonly claim?: ListThing["claim"] | undefined;
}

/**
 * A thing's own state: closed things by their status, then a note, then a
 * live claim, then its frontier. What is under it doesn't change it.
 */
export const thingState = (thing: StateFields): ThingState => {
  if (thing.status !== "open") return thing.status;
  if (thing.type === "note") return "note";
  if (thing.claim !== undefined) return "claimed";
  if (thing.frontier === "reviewable") return "reviewable";
  if (thing.frontier === "ready") return "ready";
  return "blocked";
};

/**
 * When the soonest claim among `things` expires, in ms, or null when none is
 * claimed. A claim expires without a write, so the data version doesn't move
 * when it does: the shell refreshes at this time (App.ts).
 */
export const nextClaimExpiry = (things: ReadonlyArray<ListThing>): number | null => {
  let soonest: number | null = null;
  for (const thing of things) {
    if (thing.claim === undefined) continue;
    const at = Date.parse(thing.claim.expires_at);
    if (soonest === null || at < soonest) soonest = at;
  }
  return soonest;
};

/** Whether a thing is closed: done or canceled. */
export const isClosed = (thing: { readonly status: ListThing["status"] }): boolean =>
  thing.status !== "open";

// ---------------------------------------------------------------------------
// The index: a project's things by id, and what is under each
// ---------------------------------------------------------------------------

/**
 * A project's things by id, with each one's children: the things whose
 * `parent_ids` name it, in the list's order (oldest first). A thing with two
 * parents is a child of both.
 */
export interface ThingIndex {
  readonly things: ReadonlyArray<ListThing>;
  readonly byId: ReadonlyMap<number, ListThing>;
  readonly children: (id: number) => ReadonlyArray<ListThing>;
  /** Everything under it at any depth, each once, nearest first. */
  readonly descendants: (id: number) => ReadonlyArray<ListThing>;
  /** Its child_of ancestors, nearest first, following each thing's first parent. */
  readonly ancestors: (id: number) => ReadonlyArray<ListThing>;
}

const none: ReadonlyArray<ListThing> = [];
const indexes = new WeakMap<ReadonlyArray<ListThing>, ThingIndex>();

/**
 * The index of a list. It is built once per list and kept beside it, so
 * every view that reads the same query result shares one.
 */
export const indexThings = (things: ReadonlyArray<ListThing>): ThingIndex => {
  const cached = indexes.get(things);
  if (cached !== undefined) return cached;
  const byId = new Map<number, ListThing>();
  const children = new Map<number, Array<ListThing>>();
  for (const thing of things) byId.set(thing.id, thing);
  for (const thing of things) {
    for (const parent of thing.parent_ids ?? []) {
      const list = children.get(parent);
      if (list === undefined) children.set(parent, [thing]);
      else list.push(thing);
    }
  }
  const descendants = new Map<number, ReadonlyArray<ListThing>>();
  const index: ThingIndex = {
    things,
    byId,
    children: (id) => children.get(id) ?? none,
    descendants: (id) => {
      const known = descendants.get(id);
      if (known !== undefined) return known;
      const seen = new Set<number>([id]);
      const out: Array<ListThing> = [];
      let level: ReadonlyArray<ListThing> = children.get(id) ?? none;
      while (level.length > 0) {
        const next: Array<ListThing> = [];
        for (const thing of level) {
          if (seen.has(thing.id)) continue;
          seen.add(thing.id);
          out.push(thing);
          next.push(...(children.get(thing.id) ?? none));
        }
        level = next;
      }
      descendants.set(id, out);
      return out;
    },
    ancestors: (id) => {
      const out: Array<ListThing> = [];
      const seen = new Set<number>([id]);
      let parent = byId.get(id)?.parent_ids?.[0];
      while (parent !== undefined && !seen.has(parent)) {
        const thing = byId.get(parent);
        if (thing === undefined) break;
        seen.add(parent);
        out.push(thing);
        parent = thing.parent_ids?.[0];
      }
      return out;
    },
  };
  indexes.set(things, index);
  return index;
};

// ---------------------------------------------------------------------------
// The inside cue
// ---------------------------------------------------------------------------

/** How many open tasks and plans under a thing, at any depth, are in each state that calls for attention. */
export interface InsideCounts {
  readonly reviewable: number;
  readonly claimed: number;
  readonly ready: number;
}

/** A claimed thing counts as claimed only, whatever its frontier. Notes and closed things don't count. */
export const insideCounts = (index: ThingIndex, id: number): InsideCounts => {
  let reviewable = 0;
  let claimed = 0;
  let ready = 0;
  for (const thing of index.descendants(id)) {
    const state = thingState(thing);
    if (state === "claimed") claimed++;
    else if (state === "reviewable") reviewable++;
    else if (state === "ready") ready++;
  }
  return { reviewable, claimed, ready };
};

/** One part of the inside cue: its state colour and its words. */
export interface InsideCue {
  readonly tone: Tone;
  readonly text: string;
}

/**
 * The cue beside a thing's badge: "1 inside needs review", "1 inside
 * claimed", "2 inside ready", in that order, each only when its count isn't
 * zero. A note or a closed thing has none.
 */
export const insideCue = (index: ThingIndex, thing: ListThing): ReadonlyArray<InsideCue> => {
  if (isClosed(thing) || thing.type === "note") return [];
  const counts = insideCounts(index, thing.id);
  const cue: Array<InsideCue> = [];
  if (counts.reviewable > 0)
    cue.push({
      tone: "you",
      text: `${counts.reviewable} inside ${counts.reviewable === 1 ? "needs" : "need"} review`,
    });
  if (counts.claimed > 0) cue.push({ tone: "agent", text: `${counts.claimed} inside claimed` });
  if (counts.ready > 0) cue.push({ tone: "ready", text: `${counts.ready} inside ready` });
  return cue;
};

// ---------------------------------------------------------------------------
// Reasons
// ---------------------------------------------------------------------------

/** A piece of a reason: plain words, or a reference to a thing, which a view can make a link. */
export type ReasonPart = string | { readonly ref: number };

/** One reason a thing reads blocked, or what a reviewable plan still has open. */
export interface Reason {
  readonly type: FrontierReasonType;
  readonly parts: ReadonlyArray<ReasonPart>;
}

export type FrontierReasonType = NonNullable<ListThing["frontier_reasons"]>[number]["type"];

/** The order reasons are told in: the thing's own goals first, then what is above it, under it, and before it. */
const reasonOrder: ReadonlyArray<FrontierReasonType> = [
  "no_goals",
  "goal_unapproved",
  "ancestor_unapproved",
  "ancestor_blocker",
  "unplanned_child",
  "open_child",
  "open_blocker",
  "open_descendant",
];

/** How many references a reason names before it says "and N more". */
const shown = 3;

/** `T1, T2 and T3`, or `T1, T2, T3 and 4 more`. */
const refList = (ids: ReadonlyArray<number>): ReadonlyArray<ReasonPart> => {
  const named = ids.slice(0, shown);
  const parts: Array<ReasonPart> = [];
  named.forEach((id, i) => {
    if (i > 0) parts.push(i === named.length - 1 && ids.length <= shown ? " and " : ", ");
    parts.push({ ref: id });
  });
  if (ids.length > shown) parts.push(` and ${ids.length - shown} more`);
  return parts;
};

const plural = (count: number, one: string, many: string) => (count === 1 ? one : many);

/**
 * What a thing's `frontier_reasons` say, one reason per type, in the order
 * people act on them: "it has no goals", "2 goals are not approved", "T802
 * above it has unapproved goals", "T12 must finish first". The index, when
 * given, tells an ancestor with no goals from one whose goals aren't approved.
 * A closed thing or a note has none.
 */
export const reasonsOf = (thing: ListThing, index?: ThingIndex): ReadonlyArray<Reason> => {
  if (isClosed(thing) || thing.type === "note") return [];
  const byType = new Map<FrontierReasonType, Array<number>>();
  for (const reason of thing.frontier_reasons ?? []) {
    const ids = byType.get(reason.type);
    if (ids === undefined) byType.set(reason.type, [reason.thing_id]);
    else if (!ids.includes(reason.thing_id)) ids.push(reason.thing_id);
  }
  const reasons: Array<Reason> = [];
  for (const type of reasonOrder) {
    const ids = byType.get(type);
    if (ids === undefined) continue;
    const many = ids.length > 1;
    switch (type) {
      case "no_goals":
        reasons.push({ type, parts: ["it has no goals"] });
        break;
      case "goal_unapproved":
        reasons.push({
          type,
          parts: [`${ids.length} ${plural(ids.length, "goal is", "goals are")} not approved`],
        });
        break;
      case "ancestor_unapproved": {
        const goalless = ids.filter((id) => {
          const ancestor = index?.byId.get(id);
          return ancestor !== undefined && ancestor.goals === undefined;
        });
        const unapproved = ids.filter((id) => !goalless.includes(id));
        if (unapproved.length > 0)
          reasons.push({
            type,
            parts: [
              ...refList(unapproved),
              " above it ",
              plural(unapproved.length, "has", "have"),
              " unapproved goals",
            ],
          });
        if (goalless.length > 0)
          reasons.push({
            type,
            parts: [
              ...refList(goalless),
              " above it ",
              plural(goalless.length, "has", "have"),
              " no goals",
            ],
          });
        break;
      }
      case "ancestor_blocker":
        reasons.push({ type, parts: [...refList(ids), " must finish before a plan above it"] });
        break;
      case "unplanned_child":
        reasons.push({
          type,
          parts: [...refList(ids), " under it ", many ? "have" : "has", " no goals"],
        });
        break;
      case "open_child":
        reasons.push({
          type,
          parts: [...refList(ids), " under it ", many ? "are" : "is", " open"],
        });
        break;
      case "open_blocker":
        reasons.push({ type, parts: [...refList(ids), " must finish first"] });
        break;
      case "open_descendant":
        reasons.push({
          type,
          parts: [...refList(ids), " under it ", many ? "are" : "is", " still open"],
        });
        break;
    }
  }
  return reasons;
};

/** A reason as plain text, each reference as `T<id>`. */
export const reasonText = (reason: Reason): string =>
  reason.parts.map((part) => (typeof part === "string" ? part : `T${part.ref}`)).join("");

/** A thing's reasons as one sentence: "It has no goals; T12 must finish first." Empty when there are none. */
export const reasonSentence = (reasons: ReadonlyArray<Reason>): string => {
  if (reasons.length === 0) return "";
  const text = reasons.map(reasonText).join("; ");
  return `${text.charAt(0).toUpperCase()}${text.slice(1)}.`;
};

// ---------------------------------------------------------------------------
// Progress
// ---------------------------------------------------------------------------

/**
 * A thing's one progress figure: of the tasks and plans under it at any depth
 * that aren't canceled, how many are done, and apart from those, how many
 * notes under it are open.
 */
export interface Progress {
  readonly done: number;
  readonly total: number;
  readonly openNotes: number;
}

/** Whether a descendant counts toward a plan's work progress (tasks and plans that aren't canceled). */
export const isProgressWork = (thing: Pick<ListThing, "type" | "status">): boolean =>
  thing.type !== "note" && thing.status !== "canceled";

export const progressOf = (index: ThingIndex, id: number): Progress => {
  let done = 0;
  let total = 0;
  let openNotes = 0;
  for (const thing of index.descendants(id)) {
    if (thing.type === "note") {
      if (thing.status === "open") openNotes++;
    } else if (isProgressWork(thing)) {
      total++;
      if (thing.status === "done") done++;
    }
  }
  return { done, total, openNotes };
};

/** "3/5 done", or empty when there is no work under it. */
export const progressText = ({ done, total }: Progress): string =>
  total === 0 ? "" : `${done}/${total} done`;

/** "2 open notes", or empty when there are none. */
export const openNotesText = ({ openNotes }: Progress): string =>
  openNotes === 0 ? "" : `${openNotes} open ${plural(openNotes, "note", "notes")}`;

/**
 * "1/3 goals": achieved of all, or empty when it has no goals. The counts
 * are by state (declared, approved, achieved); `unmet` counts a verdict on
 * goals already in those, so it isn't added.
 */
export const goalsText = (thing: ListThing): string => {
  const goals = thing.goals;
  if (goals === undefined) return "";
  const total = goals.declared + goals.approved + goals.achieved;
  return total === 0 ? "" : `${goals.achieved}/${total} goals`;
};

// ---------------------------------------------------------------------------
// Staleness
// ---------------------------------------------------------------------------

/** Two weeks: past this a row says "untouched since". */
export const staleAfterMs = 14 * 86_400_000;

/** Whether a thing hasn't changed for two weeks, by its `updated_at`. */
export const untouched = (thing: { readonly updated_at: string }, now: number): boolean => {
  const at = Date.parse(thing.updated_at);
  return !Number.isNaN(at) && now - at > staleAfterMs;
};
