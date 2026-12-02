import { declareKeys } from "#shell/keys";

// The list pane's keys, which help lists and `ListPane` listens for with
// `keySubscription`: up and down move the selection and open the thing;
// right and left expand and collapse a row in Plans; on a selected open
// note M, T and X, and in the Inbox space to select it for the batch bar.

export const ListKeys = declareKeys("list", [
  {
    id: "previous",
    presses: [{ key: "ArrowUp", repeat: true }],
    label: "↑",
    description: "open the previous thing in the list",
    group: "Move",
  },
  {
    id: "next",
    presses: [{ key: "ArrowDown", repeat: true }],
    label: "↓",
    description: "open the next thing in the list",
    group: "Move",
  },
  {
    id: "expand",
    presses: [{ key: "ArrowRight" }],
    label: "→",
    description: "expand the selected plan, in Plans",
    group: "Move",
  },
  {
    id: "collapse",
    presses: [{ key: "ArrowLeft" }],
    label: "←",
    description: "collapse the selected plan, in Plans",
    group: "Move",
  },
  {
    id: "move",
    presses: [{ key: "m" }],
    label: "M",
    description: "move the selected note, or the notes selected in the Inbox, under a plan",
    group: "Triage notes",
  },
  {
    id: "task",
    presses: [{ key: "t" }],
    label: "T",
    description: "make the note a task",
    group: "Triage notes",
  },
  {
    id: "cancel",
    presses: [{ key: "x" }],
    label: "X",
    description: "cancel the note",
    group: "Triage notes",
  },
  {
    id: "pick",
    presses: [{ key: " " }],
    label: "Space",
    description: "select the note for the batch bar, in the Inbox",
    group: "Triage notes",
  },
]);

export type ListKeyId = (typeof ListKeys.bindings)[number]["id"];
