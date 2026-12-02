import { Component, UiSchema } from "@effect/ui";
import { Schema } from "effect";
import { ViewName } from "#domain/View";
import { Seen, Toast } from "#domain/Write";

// The shell's contract with the areas inside it: the list pane (list/), the
// thing page (page/), the overlays (overlays/) and the graph (graph/).
//
// Read it: list `Shell` in a component's `reads` and read `h.reads.shell` in
// `view` or `$.reads.shell` in `update`:
//
//   reads: { shell: Shell }
//
// Ask the shell to act: send one of `ShellAction`'s messages from `update`.
// The shell owns the route, the open overlay and the theme, so these are how
// one area opens another without importing it:
//
//   ClickedRow: ($, { id }) => $.send(Shell, ShellAction.RequestedOpenThing({ id }))
//
// The owner is `ShellProvider` (ShellProvider.ts), which App mounts around
// every area. A test of an area gives the value with
// `s.shared(Shell, shellValue({ ... }))` and acknowledges a send with
// `s.sent(Shell, ShellAction.RequestedOpenThing({ id: 12 }))`.

/**
 * What is open over the page: nothing, the palette, capture (under a parent
 * plan, or the inbox), the move picker for notes (`makeTask` when the plan
 * chosen is where they become tasks), help, the project switcher, or the
 * graph around a thing (`id`), or of every root plan (`id: null`).
 */
export const Overlay = Schema.TaggedUnion({
  None: {},
  Palette: {},
  Capture: { parent: Schema.NullOr(Schema.Number) },
  MovePicker: { things: Schema.Array(Seen), makeTask: Schema.Boolean },
  Help: {},
  ProjectSwitcher: {},
  Graph: { id: Schema.NullOr(Schema.Number) },
});
export type Overlay = typeof Overlay.Type;

/**
 * What every area can read about where the person is.
 *
 * - `project`: the open project, or null on the All projects page.
 * - `view`: the list view the project is on.
 * - `thingId`: the thing open in the page pane, by its integer id; null
 *   when none is, or while an old id in the URL is being resolved.
 * - `overlay`: what is open over the page.
 * - `narrow`: the phone layout (under 900px wide), where the page covers
 *   the list.
 * - `now`: the shell's clock in ms, which ticks each minute, for relative
 *   times (`relativeTime(iso, now)`).
 * - `written`: the last write that landed from this page, numbered, with
 *   the things it took from where they were (`Toast.ids`), so the list can
 *   move its selection past them whichever area made the write.
 */
export const ShellValue = Schema.Struct({
  project: Schema.NullOr(Schema.String),
  view: ViewName,
  thingId: Schema.NullOr(Schema.Number),
  overlay: Overlay,
  narrow: Schema.Boolean,
  now: Schema.Number,
  written: Schema.NullOr(Schema.Struct({ seq: Schema.Number, ids: Schema.Array(Schema.Number) })),
});
export type ShellValue = typeof ShellValue.Type;

/** A shell value for tests and stories: a project on Needs you with nothing open, at a fixed time. */
export const shellValue = (value: Partial<ShellValue> = {}): ShellValue => ({
  project: "things",
  view: "needs-you",
  thingId: null,
  overlay: Overlay.cases.None.make({}),
  narrow: false,
  now: Date.parse("2026-12-02T12:00:00Z"),
  written: null,
  ...value,
});

/**
 * What an area asks of the shell. Each is a request; the shell decides what
 * it means for the route and the overlays.
 *
 * - `RequestedSelectThing`: move the selection to a thing, replacing the
 *   history entry, as the list's arrow keys do.
 * - `RequestedOpenThing`: open a thing in the page pane, as a new history
 *   entry, as a click does. On a phone the page covers the list.
 * - `RequestedCloseThing`: back to the list with nothing open (the phone's
 *   Back).
 * - `RequestedOpenView`: show another list view.
 * - `RequestedOpenGraph`: open the graph around a thing, or of every root
 *   plan with `id: null`.
 * - `RequestedOpenCapture`: open capture, under a plan or for the inbox.
 * - `RequestedOpenMovePicker`: choose a plan to move these notes under, or
 *   with `makeTask` to make them tasks under; each with the status the page
 *   saw, which the write sends as it is.
 * - `RequestedToast`: say what a write did, or why it was refused, in the
 *   one toast, with its Undo. A landed write's toast also becomes
 *   `written`.
 * - `RequestedOpenPalette`, `RequestedOpenProjectSwitcher`,
 *   `RequestedOpenHelp`: open that overlay.
 * - `RequestedCloseOverlay`: close what is open over the page.
 * - `RequestedOpenProject`: switch to a project, on its default view.
 * - `RequestedOpenProjects`: the All projects page.
 * - `RequestedNextTheme`: the next theme: system, light, dark.
 */
export const ShellAction = UiSchema.TaggedEnum({
  RequestedSelectThing: { id: Schema.Number },
  RequestedOpenThing: { id: Schema.Number },
  RequestedCloseThing: {},
  RequestedOpenView: { view: ViewName },
  RequestedOpenGraph: { id: Schema.NullOr(Schema.Number) },
  RequestedOpenCapture: { parent: Schema.NullOr(Schema.Number) },
  RequestedOpenMovePicker: { things: Schema.Array(Seen), makeTask: Schema.Boolean },
  RequestedToast: { toast: Toast },
  RequestedOpenPalette: {},
  RequestedOpenProjectSwitcher: {},
  RequestedOpenHelp: {},
  RequestedCloseOverlay: {},
  RequestedOpenProject: { project: Schema.String },
  RequestedOpenProjects: {},
  RequestedNextTheme: {},
});
export type ShellAction = typeof ShellAction.Type;

/** Every action's tag: what `ShellProvider` receives. */
export const shellActionTags = [
  "RequestedSelectThing",
  "RequestedOpenThing",
  "RequestedCloseThing",
  "RequestedOpenView",
  "RequestedOpenGraph",
  "RequestedOpenCapture",
  "RequestedOpenMovePicker",
  "RequestedToast",
  "RequestedOpenPalette",
  "RequestedOpenProjectSwitcher",
  "RequestedOpenHelp",
  "RequestedCloseOverlay",
  "RequestedOpenProject",
  "RequestedOpenProjects",
  "RequestedNextTheme",
] as const satisfies ReadonlyArray<ShellAction["_tag"]>;

/** The shell, as the areas name it in `reads` and `$.send`. */
export const Shell = Component.sharedKey({
  name: "ShellProvider",
  schema: ShellValue,
  message: ShellAction,
  receives: shellActionTags,
});
