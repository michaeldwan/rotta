import { isClosed, thingState, type ListThing, type ThingIndex } from "#domain/Thing";
import type { ViewName } from "#domain/View";

// Which things each list view holds. The sidebar's counts come from
// `viewCount` here, so a view's count is its rows' count: change a view's rows
// here and its count follows.
//
// The list views task (T1304) owns this file. These first definitions follow
// the plan's design section and the counts `/_/projects` sends
// (`ProjectCounts` in packages/core/src/dashboard/schema.ts):
//
// - Needs you: open plans that are reviewable, or whose reasons include
//   goal_unapproved or no_goals.
// - Claimed: open things a live claim holds.
// - Ready: open things whose frontier is ready that no claim holds (T1310
//   asks whether this should follow the `ready` tool instead).
// - Plans: open plans.
// - Inbox: open notes with no parent.
// - Recent: every thing, newest change first, with no count.

const byChange = (a: ListThing, b: ListThing) =>
  Date.parse(b.updated_at) - Date.parse(a.updated_at);

const hasReason = (thing: ListThing, type: string) =>
  (thing.frontier_reasons ?? []).some((reason) => reason.type === type);

/** Whether a thing is on the Needs you queue. */
export const needsYou = (thing: ListThing): boolean =>
  !isClosed(thing) &&
  thing.type !== "note" &&
  (thing.frontier === "reviewable" ||
    hasReason(thing, "goal_unapproved") ||
    hasReason(thing, "no_goals"));

/** The rows a view shows, in its order. */
export const viewThings = (view: ViewName, index: ThingIndex): ReadonlyArray<ListThing> => {
  const open = index.things.filter((thing) => !isClosed(thing));
  switch (view) {
    case "needs-you":
      return open.filter(needsYou).toSorted(byChange);
    case "claimed":
      return open.filter((thing) => thing.claim !== undefined).toSorted(byChange);
    case "ready":
      return open.filter((thing) => thingState(thing) === "ready").toSorted(byChange);
    case "plans":
      return open.filter((thing) => thing.type === "plan").toSorted(byChange);
    case "inbox":
      return open
        .filter((thing) => thing.type === "note" && (thing.parent_ids ?? []).length === 0)
        .toSorted(byChange);
    case "recent":
      return index.things.toSorted(byChange).slice(0, 40);
  }
};

/** A view's count, as the sidebar shows it: its rows. Recent has none. */
export const viewCount = (view: ViewName, index: ThingIndex): number | undefined =>
  view === "recent" ? undefined : viewThings(view, index).length;
