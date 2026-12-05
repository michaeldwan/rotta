import type { ThingIndex } from "#domain/Thing";
import { isActivityView, type ViewName } from "#domain/View";
import { reviewablePlans, viewCount } from "../list/views.ts";

/** Shared navigation state for a view entry in both the desktop sidebar and mobile tab bar. */
export interface NavItemState {
  readonly active: boolean;
  readonly count: number | undefined;
  readonly badgeTone: "agent" | "hot" | "soft-you" | undefined;
}

export const navItemState = (
  name: ViewName,
  currentView: ViewName,
  index: ThingIndex | undefined,
): NavItemState => {
  const active = name === "activity" ? isActivityView(currentView) : currentView === name;
  const count = index === undefined ? undefined : viewCount(name, index);
  const badgeTone =
    name === "activity" && count !== undefined && count > 0
      ? "agent"
      : name === "needs-you" && count !== undefined && count > 0
        ? index !== undefined && reviewablePlans(index).length > 0
          ? "hot"
          : "soft-you"
        : undefined;
  return { active, count, badgeTone };
};
