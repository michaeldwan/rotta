import type { ThingClaim } from "#domain/Api";
import type { Goal } from "@things/core/dashboard/schema";
import {
  isClosed,
  progressOf,
  reasonsOf,
  thingState,
  type ListThing,
  type Reason,
  type ThingIndex,
} from "#domain/Thing";

// Which action bar a thing gets, and what it says, from the thing's own
// state. The page draws it (ThingPage.ts); this decides it, so a test can
// check each state without a view.

export type ActionBar =
  /** Done or canceled: Reopen. */
  | { readonly _tag: "Closed"; readonly status: "done" | "canceled"; readonly changedAt: string }
  /** A reviewable plan after Close plan… or E: asks before closing. */
  | { readonly _tag: "ConfirmClose"; readonly openNotes: number }
  /** A live claim: who holds it and since when, Release claim. */
  | { readonly _tag: "Claimed"; readonly claim: ThingClaim }
  /** A reviewable plan: its goal and work counts, Close plan…. */
  | {
      readonly _tag: "Review";
      readonly goalsAchieved: number;
      readonly goals: number;
      readonly done: number;
      readonly work: number;
      readonly openNotes: number;
    }
  /** A plan with goals not approved: Approve. Its reasons say what else blocks it. */
  | { readonly _tag: "Approve"; readonly count: number; readonly reasons: ReadonlyArray<Reason> }
  /** A plan with no goals: the /things:plan command. */
  | { readonly _tag: "NoGoals"; readonly reasons: ReadonlyArray<Reason> }
  /** Ready: the /things:execute command. `built` when everything under it is closed and its goals are left to check. */
  | { readonly _tag: "Ready"; readonly built: boolean; readonly goals: number }
  /** A note: Move under a plan, Make it a task, Cancel. */
  | {
      readonly _tag: "Note";
      readonly parent: number | undefined;
      readonly changedAt: string;
      readonly stale: boolean;
    }
  /** Blocked for another reason: the reasons, with links. */
  | {
      readonly _tag: "Blocked";
      readonly reasons: ReadonlyArray<Reason>;
      readonly openChildren: number;
    };

/** A plan whose work under it is all closed: ready, and only its goals' checks are left. */
export const builtNotChecked = (index: ThingIndex, thing: ListThing): boolean => {
  if (thing.type !== "plan") return false;
  const work = index.descendants(thing.id).filter((t) => t.type !== "note");
  return work.length > 0 && work.every(isClosed);
};

/**
 * The bar for a thing. `thing` is the open thing as the detail read sent it,
 * in the list's shape; `goals` its goals; `index` the project's list once it
 * has loaded, for the counts of what is under it; `confirming` when the
 * person asked to close it and hasn't answered.
 */
export const actionBarFor = (
  thing: ListThing,
  goals: ReadonlyArray<Goal>,
  index: ThingIndex | undefined,
  confirming: boolean,
): ActionBar => {
  if (thing.status !== "open")
    return { _tag: "Closed", status: thing.status, changedAt: thing.updated_at };
  const state = thingState(thing);
  const progress = index === undefined ? undefined : progressOf(index, thing.id);
  if (confirming && state === "reviewable")
    return { _tag: "ConfirmClose", openNotes: progress?.openNotes ?? 0 };
  if (thing.claim !== undefined) return { _tag: "Claimed", claim: thing.claim };
  if (state === "reviewable")
    return {
      _tag: "Review",
      goalsAchieved: goals.filter((goal) => goal.state === "achieved").length,
      goals: goals.length,
      done: progress?.done ?? 0,
      work: progress?.total ?? 0,
      openNotes: progress?.openNotes ?? 0,
    };
  if (state === "note")
    return {
      _tag: "Note",
      parent: thing.parent_ids?.[0],
      changedAt: thing.updated_at,
      stale: thing.stale === true,
    };
  const reasons = reasonsOf(thing, index);
  const unapproved = (thing.frontier_reasons ?? []).filter((r) => r.type === "goal_unapproved");
  if (unapproved.length > 0) return { _tag: "Approve", count: unapproved.length, reasons };
  if (thing.type === "plan" && reasons.some((r) => r.type === "no_goals"))
    return { _tag: "NoGoals", reasons };
  if (state === "ready")
    return {
      _tag: "Ready",
      built: index !== undefined && builtNotChecked(index, thing),
      goals: goals.length,
    };
  return {
    _tag: "Blocked",
    reasons,
    openChildren:
      index === undefined ? 0 : index.children(thing.id).filter((t) => !isClosed(t)).length,
  };
};

/** The bar's tone: the state colour its border and wash take, when it has one. */
export const barTone = (bar: ActionBar): "you" | "agent" | "ready" | undefined => {
  switch (bar._tag) {
    case "ConfirmClose":
    case "Review":
    case "Approve":
    case "NoGoals":
      return "you";
    case "Claimed":
      return "agent";
    case "Ready":
      return "ready";
    default:
      return undefined;
  }
};

const plural = (count: number, one: string, many: string) => (count === 1 ? one : many);

/** "2 of 3 goals achieved, 4 of 5 tasks done." with the open notes after it, for a reviewable plan's bar. */
export const reviewText = (bar: Extract<ActionBar, { _tag: "Review" }>): string => {
  const goals =
    bar.goals > 0 ? `${bar.goalsAchieved} of ${bar.goals} goals achieved` : "Goals achieved";
  const work = bar.work > 0 ? `, ${bar.done} of ${bar.work} tasks done` : "";
  const notes =
    bar.openNotes > 0
      ? ` ${bar.openNotes} ${plural(bar.openNotes, "note", "notes")} filed during the work ${plural(bar.openNotes, "is", "are")} still open.`
      : "";
  return `${goals}${work}. Read each result below, then close the plan.${notes}`;
};

/** What closing a reviewable plan does to its notes, for the confirmation. */
export const confirmText = (openNotes: number): string =>
  openNotes > 0
    ? `Its ${openNotes} open ${plural(openNotes, "note moves", "notes move")} to the inbox.`
    : "Every goal is achieved and nothing under it is open.";
