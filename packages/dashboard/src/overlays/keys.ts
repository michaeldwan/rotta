import { declareKeys } from "#shell/keys";

// The global keys, which help lists and `Overlays` listens for with
// `keySubscription`. The overlays task (T1306) declares them: Cmd-K and /
// for the palette, C for capture, ? for help, 1 to 6 for the views, P for the
// project switcher, and G for the graph around the selected thing, or of all
// plans. Each sends a shell action (#shell/Shell).

export const OverlayKeys = declareKeys("overlays", []);
