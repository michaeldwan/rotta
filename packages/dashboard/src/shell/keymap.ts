import { GraphKeys } from "../graph/keys.ts";
import { ListKeys } from "../list/keys.ts";
import { OverlayKeys } from "../overlays/keys.ts";
import { PageKeys } from "../page/keys.ts";
import type { AreaKeys, KeyBinding, KeyGroup } from "./keys.ts";
import { keyGroups } from "./keys.ts";

// Every key the app declares, from each area's keys.ts. The help overlay
// lists these, and a test checks that no two bindings that can listen at the
// same time share a press.

export const allKeys: ReadonlyArray<AreaKeys> = [OverlayKeys, ListKeys, PageKeys, GraphKeys];

/** The declared bindings by help's groups, in help's order, leaving out empty groups. */
export const keysByGroup = (
  areas: ReadonlyArray<AreaKeys> = allKeys,
): ReadonlyArray<{ readonly group: KeyGroup; readonly bindings: ReadonlyArray<KeyBinding> }> =>
  keyGroups
    .map((group) => ({
      group,
      bindings: areas.flatMap((area) => area.bindings.filter((binding) => binding.group === group)),
    }))
    .filter(({ bindings }) => bindings.length > 0);
