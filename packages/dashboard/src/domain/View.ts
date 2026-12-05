import { Schema } from "effect";

// The list views a project has:
// - Now: Activity (the default, combining live claims and recent movement) and Needs you.
// - Work: Plans (sorted by subtree activity) and Ready.
// - Triage: Inbox.
// `claimed` and `recent` stay valid URL views (accessible as filter chips inside
// Activity and direct deep-links from `/` cards).

export const ViewName = Schema.Literals([
  "activity",
  "needs-you",
  "plans",
  "ready",
  "inbox",
  "claimed",
  "recent",
]);
export type ViewName = typeof ViewName.Type;

export const defaultView: ViewName = "activity";

/** The primary views shown in the sidebar and tab bar, in order (keys 1 to 5). */
export const views: ReadonlyArray<ViewName> = ["activity", "needs-you", "plans", "ready", "inbox"];

/** Whether a view renders inside the Activity lens (All / Claimed / Feed). */
export const isActivityView = (view: ViewName): boolean =>
  view === "activity" || view === "claimed" || view === "recent";

export interface ViewInfo {
  /** The view's name as the sidebar and the list header say it. */
  readonly label: string;
  /** One line under the list header. */
  readonly blurb: string;
  /** A 16-unit SVG path for the sidebar icon. */
  readonly icon: string;
  /** The sidebar section it sits in. */
  readonly section: "Now" | "Work" | "Triage";
}

export const viewInfo: Readonly<Record<ViewName, ViewInfo>> = {
  activity: {
    label: "Activity",
    blurb: "What agents hold right now and what moved last.",
    icon: "M2 8h3l2-4 2 8 2-4h3",
    section: "Now",
  },
  "needs-you": {
    label: "Needs you",
    blurb: "Only you can move these: plans to review, goals to approve, plans that have no goals.",
    icon: "M8 2.5l5.5 10h-11z",
    section: "Now",
  },
  claimed: {
    label: "Claimed",
    blurb: "An agent holds these now. A claim lapses 30 minutes after its last call.",
    icon: "M3 8h10M9 4l4 4-4 4",
    section: "Now",
  },
  plans: {
    label: "Plans",
    blurb: "Open plans, most active first, and what’s under each.",
    icon: "M3 4h10M5 8h8M7 12h6",
    section: "Work",
  },
  ready: {
    label: "Ready",
    blurb: "Nothing blocks these. Hand one to an agent with /rotta:execute.",
    icon: "M8 2.5a5.5 5.5 0 1 1 0 11a5.5 5.5 0 0 1 0-11z",
    section: "Work",
  },
  inbox: {
    label: "Inbox",
    blurb:
      "Notes filed under nothing. Triage each one: move it under a plan, make it a task, or cancel it.",
    icon: "M2.5 9.5l2-6h7l2 6v3.5h-11zM2.5 9.5h3.5l1 1.5h2l1-1.5h3.5",
    section: "Triage",
  },
  recent: {
    label: "Recent",
    blurb: "Things by when they last changed or were claimed, newest first.",
    icon: "M2 8h3l2-4 2 8 2-4h3",
    section: "Now",
  },
};

/** The graph's sidebar icon. */
export const graphIcon = "M2.5 3.5h4v3h-4zM9.5 9.5h4v3h-4zM9.5 3.5h4v3h-4zM6.5 5h3M11.5 6.5v3";
