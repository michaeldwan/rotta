import { views, type ViewName } from "#domain/View";
import { declareKeys, type KeyBinding } from "#shell/keys";

// The global keys, which help lists and `Overlays` listens for with
// `keySubscription`: Cmd-K and / for the palette, C for capture, ? for help,
// 1 to 6 for the views, P for the project switcher, and G for the graph
// around the selected thing, or of all plans. Each sends a shell action
// (#shell/Shell).
//
// The palette's binding listens anywhere, so Cmd-K also closes the palette
// and replaces help; `Overlays` leaves it alone over capture, the move
// picker, the project switcher and the graph, whose work it would throw
// away. / shares the binding, and a field with focus keeps it as a
// character.

type ViewKey = `view-${number}`;

/** One binding per view, 1 to 6 in the sidebar's order. Help shows them as one row. */
const viewKeys: ReadonlyArray<KeyBinding<ViewKey>> = views.map((_, i) => ({
  id: `view-${i + 1}` as ViewKey,
  presses: [{ key: String(i + 1) }],
  label: `1–${views.length}`,
  description: "switch view",
  group: "Move",
}));

export const OverlayKeys = declareKeys("overlays", [
  ...viewKeys,
  {
    id: "project",
    presses: [{ key: "p" }],
    label: "P",
    description: "switch project",
    group: "Move",
  },
  {
    id: "palette",
    presses: [{ key: "k", mod: true, whileTyping: true }, { key: "/" }],
    label: "⌘K or /",
    description: "search titles and ids, run an action",
    group: "Move",
    scope: "anywhere",
  },
  {
    id: "capture",
    presses: [{ key: "c" }],
    label: "C",
    description: "capture a note, task or plan",
    group: "Act",
  },
  {
    id: "graph",
    presses: [{ key: "g" }],
    label: "G",
    description: "open the graph around the selected thing, or all plans",
    group: "Graph",
  },
  {
    id: "help",
    presses: [{ key: "?" }],
    label: "?",
    description: "these keys",
    group: "Anywhere",
  },
]);

export type OverlayKey = (typeof OverlayKeys.bindings)[number]["id"];

/** The view a view key names: `view-1` is the first, or undefined for another key. */
export const viewOfKey = (id: string): ViewName | undefined => {
  const match = /^view-(\d+)$/.exec(id);
  return match === null ? undefined : views[Number(match[1]) - 1];
};
