import { declareKeys } from "#shell/keys";

// The keys inside the open graph, which help lists and `GraphView` listens
// for with `keySubscription`. Each has `scope: "graph"`, so it listens only
// while the graph is open. Enter on a focused node opens it: that is the
// node's own key handler, not a binding here.

export const GraphKeys = declareKeys("graph", [
  {
    id: "fit",
    presses: [{ key: "f" }],
    label: "F",
    description: "fit the graph to the screen",
    group: "Graph",
    scope: "graph",
  },
  {
    id: "zoomIn",
    presses: [
      { key: "+", repeat: true },
      { key: "=", repeat: true },
    ],
    label: "+",
    description: "zoom in",
    group: "Graph",
    scope: "graph",
  },
  {
    id: "zoomOut",
    presses: [{ key: "-", repeat: true }],
    label: "−",
    description: "zoom out",
    group: "Graph",
    scope: "graph",
  },
  {
    id: "dismiss",
    presses: [{ key: "Escape" }],
    label: "Esc",
    description: "close the summary, then the graph",
    group: "Graph",
    scope: "graph",
  },
  {
    id: "close",
    presses: [{ key: "g" }],
    label: "G",
    description: "close the graph",
    group: "Graph",
    scope: "graph",
  },
]);
