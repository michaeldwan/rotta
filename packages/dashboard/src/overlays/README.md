# overlays: palette, capture, move picker, help

Owned by the overlays task (T1306).

- **Entry point**: `Overlays.ts`, exporting `Overlays`. App mounts it once,
  always, on every page, with props `{ project, overlay }` (`project` is null
  on the All projects page, where only help opens). Because it is always
  mounted, its key subscription carries the global keys. It draws help
  itself and mounts the other overlays while they are open, so each starts
  fresh.
- **Files**: `Palette.ts` (the palette) over `paletteRows.ts` (its rows,
  groups and highlighting, as plain functions), `Capture.ts`,
  `MovePicker.ts`, `keys.ts` (the global keys) and `overlays.css`.
- **Not here**: the project switcher (the shell's popover,
  `#shell/ProjectSwitcher`) and the graph (`../graph`). The P and G keys
  this area declares open them through the shell.

## What is open

The shell keeps it: `props.overlay` (and `h.reads.shell.overlay`), an
`Overlay` from `#shell/Shell`: `Palette`, `Capture { parent }`,
`MovePicker { ids }`, `Help`, or another the shell draws. Each overlay
closes with `ShellAction.RequestedCloseOverlay()`.

Every overlay is the kit's `Dialog`: Escape, a press outside and its own
close or discard ask to close it, and the Dialog gives focus back to what
had it before the overlay opened. The kit handles Escape in a DOM mount,
which `TestHost` doesn't run, so a Play closes an overlay another way.

## Reading data

- The palette's results: `SearchThings` (`#queries/SearchThings`), the
  server's `api/search`. A blank query returns the things changed most
  recently; otherwise at most 50 matches and `has_more`. The palette sends
  `T12` as `12`, and lists what is under the plan being viewed (the root of
  the open thing's tree, from `ThingList`) first.
- Plans for capture and the move picker: `ThingList` (`capturePlans`).
- Help's rows: `keysByGroup()` from `#shell/keymap`, every key every area
  declared, one row per label and description, with Escape under Anywhere.

## Asking the shell

Every global key sends a `ShellAction` (`#shell/Shell`):
`RequestedOpenPalette` (or `RequestedCloseOverlay` when the palette is
open), `RequestedOpenCapture({ parent: null })`, `RequestedOpenHelp`,
`RequestedOpenView({ view })` for 1 to 6 (in the order of `views` from
`#domain/View`), `RequestedOpenProjectSwitcher`, and
`RequestedOpenGraph({ id })` around `h.reads.shell.thingId`, or `null`. A
palette result opens with `RequestedOpenThing({ id })`.

## Writes

`Capture`'s `RequestedSave` checks the draft and creates the thing, and
`MovePicker`'s `ChosePlan` moves the notes under the plan chosen, or with
`makeTask` makes them tasks under it. Each sends `SendWrite`
(`#queries/SendWrite`) and stays open until it lands: capture then opens the
new thing, and the picker closes, each reporting with
`ShellAction.RequestedToast` (the move with an Undo that moves the notes
back). A refusal stays in the overlay's status line and the toast.

## Keys

Declared in `keys.ts`. The palette's binding (Cmd-K and /) has
`scope: "anywhere"`, so it also closes the palette and replaces help; over
capture, the move picker, the project switcher or the graph `Overlays`
leaves it alone. The others listen with nothing open over the page, and
none while a field has focus, except Cmd-K.
