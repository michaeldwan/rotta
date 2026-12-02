import "./graph.css";
import { Overlay, Shell, ShellAction } from "#shell/Shell";
import { keySubscription } from "#shell/keys";
import { UiSchema } from "@effect/ui";
import { Html } from "@effect/ui/html";
import { Schema } from "effect";
import { GraphKeys } from "./keys.ts";

// The full-screen graph. The shell mounts it while the graph overlay is
// open, from a chunk of its own (`Component.lazy` in App.ts), so elkjs and
// the graph's code load only when it first opens. A PLACEHOLDER the graph
// task (T1307) replaces.
//
// Props: the open project, the thing the person opened it from (`id`), or
// null for every root plan, and the open overlay (`overlay`, for
// `keySubscription`). README.md says how this area reads data, asks the
// shell and declares keys. Close it with
// `ShellAction.RequestedCloseOverlay()`; refocus it with
// `ShellAction.RequestedOpenGraph({ id })`; open a thing with
// `ShellAction.RequestedOpenThing({ id })`, which also closes the graph.

export const GraphViewProps = Schema.Struct({
  project: Schema.String,
  id: Schema.NullOr(Schema.Number),
  overlay: Overlay,
});
export type GraphViewProps = typeof GraphViewProps.Type;

export const GraphViewMessage = UiSchema.TaggedEnum({ ClickedClose: {} });
export type GraphViewMessage = typeof GraphViewMessage.Type;

export const GraphView = Html.component({
  name: "GraphView",
  props: GraphViewProps,
  model: Schema.Null,
  message: GraphViewMessage,
  reads: { shell: Shell },
}).make({
  init: () => null,
  update: {
    ClickedClose: ($) => $.send(Shell, ShellAction.RequestedCloseOverlay()),
  },
  subscriptions: ({ props }) => [keySubscription(GraphKeys, props.overlay, () => undefined)],
  view: (h) =>
    h.div
      .class("mapfull")
      .attr("role", "dialog")
      .attr("aria-label", "graph")
      .children(
        h.header
          .class("mfh")
          .children(
            h.h2(h.props.id === null ? "All plans" : `Graph around T${h.props.id}`),
            h.span.class("sp"),
            h.button.class("btn").on("click", GraphViewMessage.ClickedClose()).children("Close"),
          ),
        h.p.class("none").children("The graph comes with the graph task."),
      ),
});
