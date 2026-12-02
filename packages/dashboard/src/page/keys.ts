import { declareKeys } from "#shell/keys";

// The thing page's keys, which help lists and `ThingPage` listens for with
// `keySubscription`. The thing page task (T1305) declares them: R focuses the
// comment box, and E on a reviewable plan opens the Close plan confirmation.

export const PageKeys = declareKeys("page", []);
