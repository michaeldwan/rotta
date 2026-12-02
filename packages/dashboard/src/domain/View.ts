import { Schema } from "effect";

// The list views a project has: the queues (Needs you, Claimed, Ready) and
// the browsing views (Plans, Inbox, Recent). The name is the `view` search
// param of a project's URL; Needs you, the default, is left out of it.
// Which things each view holds is the list pane's (list/views.ts).

export const ViewName = Schema.Literals([
  "needs-you",
  "claimed",
  "ready",
  "plans",
  "inbox",
  "recent",
]);
export type ViewName = typeof ViewName.Type;

export const defaultView: ViewName = "needs-you";

/** Every view, in the sidebar's order, which is also the order the 1 to 6 keys follow. */
export const views: ReadonlyArray<ViewName> = ViewName.literals;

export interface ViewInfo {
  /** The view's name as the sidebar and the list header say it. */
  readonly label: string;
  /** One line under the list header. */
  readonly blurb: string;
  /** A 16-unit SVG path for the sidebar icon. */
  readonly icon: string;
  /** The sidebar section it sits in. */
  readonly section: "Queues" | "Browse";
}

export const viewInfo: Readonly<Record<ViewName, ViewInfo>> = {
  "needs-you": {
    label: "Needs you",
    blurb: "Only you can move these: plans to review, goals to approve, plans that have no goals.",
    icon: "M8 2.5l5.5 10h-11z",
    section: "Queues",
  },
  claimed: {
    label: "Claimed",
    blurb: "An agent holds these now. A claim lapses 30 minutes after its last call.",
    icon: "M3 8h10M9 4l4 4-4 4",
    section: "Queues",
  },
  ready: {
    label: "Ready",
    blurb: "Nothing blocks these. Hand one to an agent with /things:execute.",
    icon: "M8 2.5a5.5 5.5 0 1 1 0 11a5.5 5.5 0 0 1 0-11z",
    section: "Queues",
  },
  plans: {
    label: "Plans",
    blurb: "Every open plan and what’s under it.",
    icon: "M3 4h10M5 8h8M7 12h6",
    section: "Browse",
  },
  inbox: {
    label: "Inbox",
    blurb:
      "Notes filed under nothing. Triage each one: move it under a plan, make it a task, or cancel it.",
    icon: "M2.5 9.5l2-6h7l2 6v3.5h-11zM2.5 9.5h3.5l1 1.5h2l1-1.5h3.5",
    section: "Browse",
  },
  recent: {
    label: "Recent",
    blurb: "Things by when they last changed, newest first.",
    icon: "M2 8h3l2-4 2 8 2-4h3",
    section: "Browse",
  },
};

/** The graph's sidebar icon. */
export const graphIcon = "M2.5 3.5h4v3h-4zM9.5 9.5h4v3h-4zM9.5 3.5h4v3h-4zM6.5 5h3M11.5 6.5v3";
