import { declareKeys } from "#shell/keys";

// The keys inside the open graph, which help lists and `GraphView` listens
// for with `keySubscription`. The graph task (T1307) declares them with
// `scope: "graph"`, so they listen only while the graph is open: F to fit,
// + and - to zoom, and Escape or G to close.

export const GraphKeys = declareKeys("graph", []);
