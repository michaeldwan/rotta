import { declareKeys } from "#shell/keys";

// The list pane's keys, which help lists and `ListPane` listens for with
// `keySubscription`. The list views task (T1304) declares them: up and down
// to move the selection, and on a selected open note M, T, X and, in the
// inbox, space; right and left expand and collapse a plan in Plans.
//
// declareKeys("list", [
//   { id: "next", presses: [{ key: "ArrowDown", repeat: true }], label: "↑ ↓",
//     description: "previous or next in the list", group: "Move" },
//   ...
// ])

export const ListKeys = declareKeys("list", []);
