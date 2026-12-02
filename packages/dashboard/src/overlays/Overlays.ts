import "./overlays.css";
import { keysByGroup } from "#shell/keymap";
import { keySubscription, type KeyBinding, type KeyGroup } from "#shell/keys";
import { Overlay, Shell, ShellAction } from "#shell/Shell";
import { UiSchema } from "@effect/ui";
import { Dialog } from "@effect/ui-kit";
import { Html } from "@effect/ui/html";
import { Schema } from "effect";
import { Capture } from "./Capture.ts";
import { OverlayKeys, type OverlayKey, viewOfKey } from "./keys.ts";
import { MovePicker } from "./MovePicker.ts";
import { Palette } from "./Palette.ts";

// The overlays over the page: the palette, capture, the move picker and
// help, and the global keys that open them. The shell keeps which one is
// open (`props.overlay`), and App mounts this component always, so its key
// subscription carries the global keys on every page.
//
// Each overlay mounts while it is open, so it starts fresh every time.
// Escape, a press outside and its own close or discard ask the shell to
// close it; the kit's Dialog then gives focus back to what had it before the
// overlay opened.
//
// Props: the open project, or null on the All projects page, where only help
// opens, and what is open over the page (`overlay`).

export const OverlaysProps = Schema.Struct({
  project: Schema.NullOr(Schema.String),
  overlay: Overlay,
});
export type OverlaysProps = typeof OverlaysProps.Type;

export const OverlaysMessage = UiSchema.TaggedEnum({
  PressedKey: { id: Schema.String },
  RequestedCloseHelp: {},
});
export type OverlaysMessage = typeof OverlaysMessage.Type;

/**
 * Whether a global key acts with `overlay` open in `project`. Only help acts
 * on the All projects page. The palette's key opens it over the page or
 * help, and closes it; over capture, the move picker, the project switcher
 * or the graph it does nothing, rather than throw that work away.
 */
export const keyActs = (id: OverlayKey, project: string | null, overlay: Overlay): boolean => {
  if (project === null) return id === "help";
  if (id !== "palette") return overlay._tag === "None";
  return overlay._tag === "None" || overlay._tag === "Palette" || overlay._tag === "Help";
};

/** What a global key asks of the shell. */
export const keyAction = (
  id: OverlayKey,
  overlay: Overlay,
  thingId: number | null,
): ShellAction | undefined => {
  const view = viewOfKey(id);
  if (view !== undefined) return ShellAction.RequestedOpenView({ view });
  switch (id) {
    case "palette":
      return overlay._tag === "Palette"
        ? ShellAction.RequestedCloseOverlay()
        : ShellAction.RequestedOpenPalette();
    case "capture":
      return ShellAction.RequestedOpenCapture({ parent: null });
    case "help":
      return ShellAction.RequestedOpenHelp();
    case "project":
      return ShellAction.RequestedOpenProjectSwitcher();
    case "graph":
      return ShellAction.RequestedOpenGraph({ id: thingId });
    default:
      return undefined;
  }
};

/** A row help shows: a key's label and what it does. */
export interface HelpRow {
  readonly label: string;
  readonly description: string;
}

/**
 * Help's rows: every declared key by group, one row per label and
 * description (the six view keys are one row, 1–6), with Escape under
 * Anywhere. Escape isn't a declared key: each overlay closes on it itself.
 */
export const helpRows = (
  groups: ReadonlyArray<{
    readonly group: KeyGroup;
    readonly bindings: ReadonlyArray<KeyBinding>;
  }> = keysByGroup(),
): ReadonlyArray<{ readonly group: KeyGroup; readonly rows: ReadonlyArray<HelpRow> }> => {
  const escape: HelpRow = { label: "esc", description: "close what’s open" };
  const out = groups.map(({ group, bindings }) => {
    const rows: Array<HelpRow> = [];
    for (const { label, description } of bindings)
      if (!rows.some((row) => row.label === label && row.description === description))
        rows.push({ label, description });
    return { group, rows: group === "Anywhere" ? [...rows, escape] : rows };
  });
  return out.some(({ group }) => group === "Anywhere")
    ? out
    : [...out, { group: "Anywhere", rows: [escape] }];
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
    PressedKey: ($, { id }) => {
      const action = keyAction(id as OverlayKey, $.props.overlay, $.reads.shell.thingId);
      return action === undefined ? $.model : $.send(Shell, action);
    },
    RequestedCloseHelp: ($) => $.send(Shell, ShellAction.RequestedCloseOverlay()),
  },
  subscriptions: ({ props }) => [
    keySubscription(OverlayKeys, props.overlay, (id) =>
      keyActs(id, props.project, props.overlay) ? OverlaysMessage.PressedKey({ id }) : undefined,
    ),
  ],
  view: (h) => {
    const { project, overlay } = h.props;
    return h.div.class("overlays").children(
      project !== null && overlay._tag === "Palette" && Palette(h, { props: { project } }),
      project !== null &&
        overlay._tag === "Capture" &&
        Capture(h, { props: { project, initialParent: overlay.parent } }),
      project !== null &&
        overlay._tag === "MovePicker" &&
        MovePicker(h, {
          key: `${overlay.makeTask ? "task" : "move"}:${overlay.things.map(({ id }) => id).join(",")}`,
          props: { project, things: overlay.things, makeTask: overlay.makeTask },
        }),
      overlay._tag === "Help" &&
        Dialog(h, {
          props: { open: true },
          onEmit: {
            RequestedOpen: () => undefined,
            RequestedClose: () => OverlaysMessage.RequestedCloseHelp(),
            Settled: () => undefined,
          },
          view: (dialog) =>
            h.div.class("overlay").children(
              dialog.portal(h.div)?.children(
                dialog.backdrop(h.div.class("scrim")),
                dialog.viewport(h.div.class("ovp")).children(
                  dialog.popup(h.div.class("help")).children(
                    h.div
                      .class("hhead")
                      .children(
                        dialog.title(h.h2).children("Keys"),
                        dialog
                          .close(h.button.class("hclose"))
                          .attr("aria-label", "Close")
                          .children("✕"),
                      ),
                    helpRows().map(({ group, rows }) =>
                      h.section
                        .key(group)
                        .attr("aria-label", group)
                        .children(
                          h.h3(group),
                          h.dl.children(
                            rows.map((row) =>
                              h.div
                                .key(`${row.label} ${row.description}`)
                                .children(h.dt.children(h.kbd(row.label)), h.dd(row.description)),
                            ),
                          ),
                        ),
                    ),
                  ),
                ),
              ),
            ),
        }),
    );
  },
});
