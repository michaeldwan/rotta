import { insideCounts, isClosed, thingState, type ListThing, type ThingIndex } from "#domain/Thing";
import { dayLabel, monthLabel } from "#domain/Time";
import type { ViewName } from "#domain/View";

// Which things each list view holds, in what groups and order. The sidebar
// and the tab bar count each view with `viewCount`.
//
// - Activity (default): live claims ("Running now") first, followed by recent
//   movement grouped by day (excluding items already in Running now).
// - Needs you: open plans that are reviewable, or whose frontier reasons
//   include goal_unapproved or no_goals, grouped by what the person does:
//   Review and close, Approve goals, Give it goals. Each plan sits in the
//   first group it fits, so the count is the rows.
// - Claimed: open things a live claim holds, newest claim first.
// - Ready: open things whose own frontier is `ready` and that no live claim
//   holds. Splits into Ready to build and Built, goals not checked.
// - Plans: every open plan, as a tree from the plans with no open parent,
//   ordered by subtree liveness (live claims inside, then latest descendant
//   activity), or by state when requested.
// - Inbox: open notes with no parent, by month of last change.
// - Recent: the things that changed or were claimed last, newest first, by day,
//   uncounted.

/** One group of rows under a heading. */
export interface Group {
  /** Tells groups apart; labels can repeat across views. */
  readonly key: string;
  readonly label: string;
  /** One line under the heading. */
  readonly hint?: string | undefined;
  readonly things: ReadonlyArray<ListThing>;
}

/** What the list pane picks within a view: the Inbox's subtype filter and Plans' sort. */
export interface ViewFilter {
  /** A subtype, `untyped` for notes with none, or `all`. */
  readonly subtype?: string | undefined;
  /** Plans root ordering: `active` (subtree liveness, default) or `state`. */
  readonly planSort?: "active" | "state" | undefined;
}

export type PlanSort = "active" | "state";

/** How many things Activity's feed and Recent show. */
export const recentLimit = 50;

/** The Inbox's name for a note with no subtype. */
export const untyped = "untyped";

const memos = new WeakMap<ThingIndex, Map<string, unknown>>();

const memo = <A>(index: ThingIndex, key: string, derive: () => A): A => {
  let known = memos.get(index);
  if (known === undefined) memos.set(index, (known = new Map()));
  if (known.has(key)) return known.get(key) as A;
  const value = derive();
  known.set(key, value);
  return value;
};

/** When a thing was last active: its live claim time when newer than `updated_at`. */
export const activityTime = (thing: ListThing): string =>
  thing.claim !== undefined && thing.claim.claimed_at > thing.updated_at
    ? thing.claim.claimed_at
    : thing.updated_at;

const byChange = (a: ListThing, b: ListThing) =>
  a.updated_at < b.updated_at ? 1 : a.updated_at > b.updated_at ? -1 : 0;

const byActivity = (a: ListThing, b: ListThing) => {
  const ta = activityTime(a);
  const tb = activityTime(b);
  return ta < tb ? 1 : ta > tb ? -1 : 0;
};

const byClaimTime = (a: ListThing, b: ListThing) => {
  const ca = a.claim?.claimed_at ?? a.updated_at;
  const cb = b.claim?.claimed_at ?? b.updated_at;
  return ca < cb ? 1 : ca > cb ? -1 : a.id - b.id;
};

/** Every thing, newest updated_at first. */
const newestFirst = (index: ThingIndex): ReadonlyArray<ListThing> =>
  memo(index, "newest", () => index.things.toSorted(byChange));

/** Every thing, newest activity (updated_at or live claim) first. */
const newestByActivity = (index: ThingIndex): ReadonlyArray<ListThing> =>
  memo(index, "newestActivity", () => index.things.toSorted(byActivity));

const monthNames = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];

/** "October 2026", as `monthLabel` says it, without Intl's cost per row. */
const monthOf = (iso: string): string => {
  const at = new Date(iso);
  return Number.isNaN(at.getTime())
    ? monthLabel(iso)
    : `${monthNames[at.getMonth()]} ${at.getFullYear()}`;
};

const hasReason = (thing: ListThing, type: string) =>
  (thing.frontier_reasons ?? []).some((reason) => reason.type === type);

const isOpen = (thing: ListThing) => !isClosed(thing);

/** Which Needs you group a thing is in, or undefined when it isn't on the queue. */
const needsYouGroup = (thing: ListThing): "review" | "approve" | "goals" | undefined => {
  if (isClosed(thing) || thing.type !== "plan") return undefined;
  if (thing.frontier === "reviewable") return "review";
  if (hasReason(thing, "goal_unapproved")) return "approve";
  if (hasReason(thing, "no_goals")) return "goals";
  return undefined;
};

/** Whether a thing is on the Needs you queue. */
export const needsYou = (thing: ListThing): boolean => needsYouGroup(thing) !== undefined;

/** Open plans finished and waiting for review. */
export const reviewablePlans = (index: ThingIndex): ReadonlyArray<ListThing> =>
  memo(index, "reviewable", () =>
    newestByActivity(index).filter((thing) => needsYouGroup(thing) === "review"),
  );

/** Open things currently held by a live claim, newest claim first. */
export const liveClaimed = (index: ThingIndex): ReadonlyArray<ListThing> =>
  memo(index, "claimed", () =>
    index.things
      .filter((thing) => isOpen(thing) && thing.claim !== undefined)
      .toSorted(byClaimTime),
  );

/** Whether a thing is on the Ready queue: open, its own frontier ready, and no live claim on it. */
export const isReady = (thing: ListThing): boolean => thingState(thing) === "ready";

/** A ready plan whose work is built: it has tasks or plans under it, every one closed. */
export const builtNotChecked = (index: ThingIndex, thing: ListThing): boolean => {
  if (thing.type !== "plan") return false;
  const work = index.descendants(thing.id).filter((child) => child.type !== "note");
  return work.length > 0 && work.every(isClosed);
};

/** The open notes with no parent, newest change first. */
export const inboxNotes = (index: ThingIndex): ReadonlyArray<ListThing> =>
  memo(index, "inbox", () =>
    newestFirst(index).filter(
      (thing) => isOpen(thing) && thing.type === "note" && (thing.parent_ids ?? []).length === 0,
    ),
  );

/** A note's subtype as the Inbox filters it. */
export const subtypeOf = (thing: ListThing): string => thing.subtype ?? untyped;

/** The Inbox's subtype filters: `all`, then each subtype with its count, most first. */
export const inboxSubtypes = (
  index: ThingIndex,
): ReadonlyArray<{ readonly subtype: string; readonly count: number }> =>
  memo(index, "subtypes", () => {
    const notes = inboxNotes(index);
    const counts = new Map<string, number>();
    for (const note of notes) counts.set(subtypeOf(note), (counts.get(subtypeOf(note)) ?? 0) + 1);
    return [
      { subtype: "all", count: notes.length },
      ...[...counts]
        .toSorted((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        .map(([subtype, count]) => ({ subtype, count })),
    ];
  });

/** Splits things, in order, into groups by a label, in the order each label first appears. */
const groupBy = (
  things: ReadonlyArray<ListThing>,
  label: (thing: ListThing) => string,
): ReadonlyArray<Group> => {
  const groups = new Map<string, Array<ListThing>>();
  for (const thing of things) {
    const key = label(thing);
    const list = groups.get(key);
    if (list === undefined) groups.set(key, [thing]);
    else list.push(thing);
  }
  return [...groups].map(([label, things]) => ({ key: label, label, things }));
};

/**
 * A grouped view's groups, each with its rows in order, leaving out empty
 * groups. Plans has none: it's a tree (`treeRows`). `now` names day headings.
 */
export const viewGroups = (
  view: ViewName,
  index: ThingIndex,
  now: number,
  filter: ViewFilter = {},
): ReadonlyArray<Group> =>
  memo(
    index,
    `groups ${view} ${filter.subtype ?? "all"} ${view === "recent" || view === "activity" ? now : ""}`,
    () => {
      const open = newestFirst(index).filter(isOpen);
      const groups = ((): ReadonlyArray<Group> => {
        switch (view) {
          case "activity": {
            const running = liveClaimed(index);
            const runningIds = new Set(running.map((thing) => thing.id));
            const feed = newestByActivity(index)
              .filter((thing) => !runningIds.has(thing.id))
              .slice(0, recentLimit);
            return [
              {
                key: "running",
                label: "Running now",
                things: running,
              },
              ...groupBy(feed, (thing) => dayLabel(activityTime(thing), now)),
            ];
          }
          case "needs-you": {
            const queue = open.filter(needsYou);
            return [
              {
                key: "review",
                label: "Review and close",
                hint: "Work is done and every goal is marked achieved. Read each result, then close the plan or send it back.",
                things: queue.filter((thing) => needsYouGroup(thing) === "review"),
              },
              {
                key: "approve",
                label: "Approve goals",
                hint: "The goals are written but not approved, so nothing under the plan can start.",
                things: queue.filter((thing) => needsYouGroup(thing) === "approve"),
              },
              {
                key: "goals",
                label: "Give it goals",
                hint: "A plan with no goals can’t be worked.",
                things: queue.filter((thing) => needsYouGroup(thing) === "goals"),
              },
            ];
          }
          case "claimed":
            return [
              {
                key: "claimed",
                label: "Running now",
                things: liveClaimed(index),
              },
            ];
          case "ready": {
            const ready = open.filter(isReady);
            return [
              {
                key: "build",
                label: "Ready to build",
                hint: "No agent has picked these up.",
                things: ready.filter((thing) => !builtNotChecked(index, thing)),
              },
              {
                key: "check",
                label: "Built, goals not checked",
                hint: "Everything under the plan is closed. An agent still has to run each goal’s check.",
                things: ready.filter((thing) => builtNotChecked(index, thing)),
              },
            ];
          }
          case "plans":
            return [];
          case "inbox": {
            const subtype = filter.subtype ?? "all";
            const notes = inboxNotes(index).filter(
              (note) => subtype === "all" || subtypeOf(note) === subtype,
            );
            return groupBy(notes, (note) => `Last changed ${monthOf(note.updated_at)}`);
          }
          case "recent":
            return groupBy(newestByActivity(index).slice(0, recentLimit), (thing) =>
              dayLabel(activityTime(thing), now),
            );
        }
      })();
      return groups.filter((group) => group.things.length > 0);
    },
  );

// ---------------------------------------------------------------------------
// Plans: the tree
// ---------------------------------------------------------------------------

const stateRank: Readonly<Record<string, number>> = {
  reviewable: 0,
  claimed: 1,
  ready: 2,
  blocked: 3,
};

/** Live execution and latest activity inside a plan's subtree (itself + all descendants). */
export interface SubtreeActivity {
  readonly hasLiveClaim: boolean;
  readonly lastActivityAt: string;
  readonly liveClaims: ReadonlyArray<ListThing>;
}

/** Computes subtree liveness for a thing, memoized on the index. */
export const subtreeActivity = (index: ThingIndex, id: number): SubtreeActivity =>
  memo(index, `subtree:${id}`, () => {
    const root = index.byId.get(id);
    let lastActivityAt = root === undefined ? "" : activityTime(root);
    const liveClaims: Array<ListThing> = [];
    if (root !== undefined && isOpen(root) && root.claim !== undefined) liveClaims.push(root);
    for (const child of index.descendants(id)) {
      const at = activityTime(child);
      if (at > lastActivityAt) lastActivityAt = at;
      if (isOpen(child) && child.claim !== undefined) liveClaims.push(child);
    }
    liveClaims.sort(byClaimTime);
    const counts = insideCounts(index, id);
    return {
      hasLiveClaim: liveClaims.length > 0 || counts.claimed > 0,
      lastActivityAt,
      liveClaims,
    };
  });

/**
 * The open plans with no open parent.
 * - `active` (default): plans with live claims in their subtree first, then
 *   most recent subtree activity (including descendants and claims), then state.
 * - `state`: needs review, claimed, ready, blocked, each by last change.
 */
export const planRoots = (index: ThingIndex, sort: PlanSort = "active"): ReadonlyArray<ListThing> =>
  memo(index, `roots:${sort}`, () => {
    const roots = newestFirst(index).filter(
      (thing) =>
        isOpen(thing) &&
        thing.type === "plan" &&
        !(thing.parent_ids ?? []).some((id) => {
          const parent = index.byId.get(id);
          return parent !== undefined && isOpen(parent);
        }),
    );
    if (sort === "state") {
      return roots.toSorted(
        (a, b) =>
          (stateRank[thingState(a)] ?? 4) - (stateRank[thingState(b)] ?? 4) || byChange(a, b),
      );
    }
    return roots.toSorted((a, b) => {
      const sa = subtreeActivity(index, a.id);
      const sb = subtreeActivity(index, b.id);
      if (sa.hasLiveClaim !== sb.hasLiveClaim) return sa.hasLiveClaim ? -1 : 1;
      if (sa.lastActivityAt !== sb.lastActivityAt)
        return sa.lastActivityAt < sb.lastActivityAt ? 1 : -1;
      return (stateRank[thingState(a)] ?? 4) - (stateRank[thingState(b)] ?? 4) || b.id - a.id;
    });
  });

/**
 * Siblings in dependency order: a thing comes after the siblings that must
 * finish before it (its `blocks` edges), by the length of that chain, then
 * by id.
 */
export const dependencyOrder = (siblings: ReadonlyArray<ListThing>): ReadonlyArray<ListThing> => {
  const byId = new Map(siblings.map((thing) => [thing.id, thing]));
  const levels = new Map<number, number>();
  const level = (id: number, seen: ReadonlySet<number>): number => {
    const known = levels.get(id);
    if (known !== undefined) return known;
    if (seen.has(id)) return 0;
    const blockers = (byId.get(id)?.edges?.incoming?.blocks ?? []).filter((other) =>
      byId.has(other),
    );
    const inside = new Set(seen).add(id);
    const value =
      blockers.length === 0 ? 0 : 1 + Math.max(...blockers.map((other) => level(other, inside)));
    levels.set(id, value);
    return value;
  };
  return siblings.toSorted(
    (a, b) => level(a.id, new Set()) - level(b.id, new Set()) || a.id - b.id,
  );
};

/** A plan's open children as the tree shows them: plans by subtree activity, tasks in dependency order, then notes. */
export const treeChildren = (index: ThingIndex, id: number): ReadonlyArray<ListThing> => {
  const open = index.children(id).filter(isOpen);
  return [
    ...open
      .filter((thing) => thing.type === "plan")
      .toSorted((a, b) => {
        const sa = subtreeActivity(index, a.id);
        const sb = subtreeActivity(index, b.id);
        if (sa.hasLiveClaim !== sb.hasLiveClaim) return sa.hasLiveClaim ? -1 : 1;
        if (sa.lastActivityAt !== sb.lastActivityAt)
          return sa.lastActivityAt < sb.lastActivityAt ? 1 : -1;
        return byChange(a, b);
      }),
    ...dependencyOrder(open.filter((thing) => thing.type === "task")),
    ...open.filter((thing) => thing.type === "note").toSorted(byChange),
  ];
};

/** The things Expand all opens: every open task or plan with open things under it. */
export const expandable = (index: ThingIndex): ReadonlyArray<number> =>
  index.things
    .filter(
      (thing) => isOpen(thing) && thing.type !== "note" && index.children(thing.id).some(isOpen),
    )
    .map((thing) => thing.id);

/** One row of the Plans tree. */
export interface TreeRow {
  readonly thing: ListThing;
  readonly depth: number;
  /** How many open things are under it, so a row with any gets a caret. */
  readonly openChildren: number;
  readonly expanded: boolean;
  /** How many closed things are under an expanded row, told after its open ones. */
  readonly closed: number;
}

/** The Plans tree's rows, top to bottom, with the things in `expanded` open. A thing reached twice shows once. */
export const treeRows = (
  index: ThingIndex,
  expanded: ReadonlySet<number>,
  sort: PlanSort = "active",
): ReadonlyArray<TreeRow> =>
  memo(index, `tree ${sort} ${[...expanded].toSorted((a, b) => a - b).join(",")}`, () => {
    const rows: Array<TreeRow> = [];
    const seen = new Set<number>();
    const walk = (thing: ListThing, depth: number) => {
      if (seen.has(thing.id)) return;
      seen.add(thing.id);
      const children = treeChildren(index, thing.id);
      const open = expanded.has(thing.id) && children.length > 0;
      rows.push({
        thing,
        depth,
        openChildren: children.length,
        expanded: open,
        closed: open ? index.children(thing.id).filter(isClosed).length : 0,
      });
      if (open) for (const child of children) walk(child, depth + 1);
    };
    for (const root of planRoots(index, sort)) walk(root, 0);
    return rows;
  });

// ---------------------------------------------------------------------------
// Rows and counts
// ---------------------------------------------------------------------------

/** The open plans, Plans' count. */
const openPlans = (index: ThingIndex) =>
  memo(index, "plans", () =>
    newestFirst(index).filter((thing) => isOpen(thing) && thing.type === "plan"),
  );

/** The rows a view's count counts, in its order: its groups' rows, or for Plans every open plan. */
export const viewThings = (
  view: ViewName,
  index: ThingIndex,
  now: number = Date.now(),
  filter: ViewFilter = {},
): ReadonlyArray<ListThing> =>
  view === "plans"
    ? openPlans(index)
    : viewGroups(view, index, now, filter).flatMap((group) => group.things);

/**
 * A view's count, as the sidebar shows it.
 * - Activity shows the number of live claims when > 0, else nothing.
 * - Recent has no count.
 * - Every other view counts its rows (Plans counts all open plans; Inbox all notes).
 */
export const viewCount = (view: ViewName, index: ThingIndex): number | undefined => {
  if (view === "recent") return undefined;
  if (view === "activity") {
    const live = liveClaimed(index).length;
    return live > 0 ? live : undefined;
  }
  return viewThings(view, index).length;
};

/**
 * The row to land on once `ids` leave the list: the first row after the
 * selection that stays, else the last one before it, else none.
 */
export const nextAfter = (
  rows: ReadonlyArray<number>,
  selected: number | null,
  ids: ReadonlyArray<number>,
): number | null => {
  const gone = new Set(ids);
  const at = selected === null ? -1 : rows.indexOf(selected);
  for (let i = at + 1; i < rows.length; i++) if (!gone.has(rows[i]!)) return rows[i]!;
  for (let i = at - 1; i >= 0; i--) if (!gone.has(rows[i]!)) return rows[i]!;
  return null;
};
