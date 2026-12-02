import "./overlays.css";
import { Overlay, Shell, ShellAction } from "#shell/Shell";
import { keySubscription } from "#shell/keys";
import { UiSchema } from "@effect/ui";
import { Dialog } from "@effect/ui-kit";
import { Html } from "@effect/ui/html";
import { Schema } from "effect";
import { OverlayKeys } from "./keys.ts";

// The overlays over the page: the palette, capture, the move picker and
// help. The shell keeps which one is open (`h.reads.shell.overlay`) and
// mounts this component always, so its key subscription carries the global
// keys. A PLACEHOLDER the overlays task (T1306) replaces: it opens a plain
// dialog naming the overlay, with a Close button.
//
// Props: the open project, or null on the All projects page, and what is
// open over the page (`overlay`). Close an overlay with
// `ShellAction.RequestedCloseOverlay()`. README.md says how this area reads
// data, asks the shell and declares keys.

export const OverlaysProps = Schema.Struct({
  project: Schema.NullOr(Schema.String),
  overlay: Overlay,
});
export type OverlaysProps = typeof OverlaysProps.Type;

export const OverlaysMessage = UiSchema.TaggedEnum({ RequestedCloseDialog: {} });
export type OverlaysMessage = typeof OverlaysMessage.Type;

/** The overlays this area draws, and the title each placeholder dialog has. */
const titles: Partial<Record<Overlay["_tag"], string>> = {
  Palette: "Search or jump",
  Capture: "Capture",
  MovePicker: "Move under a plan",
  Help: "Keys",
};

export const Overlays = Html.component({
  name: "Overlays",
  props: OverlaysProps,
  model: Schema.Null,
  message: OverlaysMessage,
  reads: { shell: Shell },
}).make({
  init: () => null,
  update: {
    RequestedCloseDialog: ($) => $.send(Shell, ShellAction.RequestedCloseOverlay()),
  },
  subscriptions: ({ props }) => [keySubscription(OverlayKeys, props.overlay, () => undefined)],
  view: (h) => {
    const title = titles[h.reads.shell.overlay._tag];
    return Dialog(h, {
      props: { open: title !== undefined },
      onEmit: {
        RequestedOpen: () => undefined,
        RequestedClose: () => OverlaysMessage.RequestedCloseDialog(),
        Settled: () => undefined,
      },
      view: (dialog) =>
        h.div
          .class("overlays")
          .children(
            dialog
              .portal(h.div)
              ?.children(
                dialog.backdrop(h.div.class("scrim")),
                dialog
                  .viewport(h.div.class("dialog-viewport"))
                  .children(
                    dialog
                      .popup(h.div.class("dialog"))
                      .children(
                        dialog.title(h.h2).children(title ?? ""),
                        dialog
                          .description(h.p)
                          .children("This overlay comes with the overlays task."),
                        dialog.close(h.button.class("btn")).children("Close"),
                      ),
                  ),
              ),
          ),
    });
  },
});
