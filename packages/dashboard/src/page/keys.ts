import { declareKeys } from "#shell/keys";

// The thing page's keys, which help lists and `ThingArticle` (ThingPage.ts)
// listens for with `keySubscription`: R focuses the comment box, and E on a
// reviewable plan opens the Close plan confirmation.

export const PageKeys = declareKeys("page", [
  {
    id: "close",
    presses: [{ key: "e" }],
    label: "E",
    description: "close the open plan once it needs review (asks first)",
    group: "Act",
  },
  {
    id: "reply",
    presses: [{ key: "r" }],
    label: "R",
    description: "reply: focus the comment box",
    group: "Act",
  },
]);
