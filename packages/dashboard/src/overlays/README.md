# overlays: palette, capture, move picker, help

Owned by the overlays task (T1306).

- **Entry point**: `Overlays.ts`, exporting `Overlays`. App mounts it once,
  always, on every page, with props `{ project, overlay }` (`project` is null
  on the All projects page). Because it is always mounted, its key
  subscription carries the global keys.
- **Owns**: the four overlays and the global keys (`keys.ts`), and
  `overlays.css`.
- **Not here**: the project switcher (the shell's popover,
  `#shell/ProjectSwitcher`) and the graph (`../graph`). Both are opened by
  the same kind of shell action, and the P and G keys this task declares
  send them.

## What is open

The shell keeps it: `props.overlay` (and `h.reads.shell.overlay`), an
`Overlay` from `#shell/Shell`: `Palette`, `Capture { parent }`,
`MovePicker { ids }`, `Help`, or another the shell draws. Close with
`ShellAction.RequestedCloseOverlay()`.

## Reading data

- The palette's results: the server's search, `api/search`
  (`SearchResponse` in `#domain/Api`); add a query under `../queries` for
  it, or filter `ThingList` (`#queries/ThingList`) with `indexThings`.
- Plans for capture and the move picker: `ThingList` with `indexThings`.
- Help's rows: `keysByGroup()` from `#shell/keymap`, every key every area
  declared.

## Asking the shell

Every global key sends a `ShellAction` (`#shell/Shell`):
`RequestedOpenPalette`, `RequestedOpenCapture({ parent: null })`,
`RequestedOpenHelp`, `RequestedOpenView({ view })` for 1 to 6 (in the
order of `views` from `#domain/View`), `RequestedOpenProjectSwitcher`, and
`RequestedOpenGraph({ id })` around `h.reads.shell.thingId`, or `null`.
A palette result opens with `RequestedOpenThing({ id })`. Capture and the
move picker write through the write API (T1302).

## Keys

Declare them in `keys.ts` with `declareKeys("overlays", [...])`. Use
`scope: "anywhere"` for a key that works with an overlay open (Cmd-K), and
`whileTyping: true` for one that works in a field. Listen in `Overlays` with
`keySubscription(OverlayKeys, props.overlay, (id) => message)`.

## Shared pieces

`.scrim` and the tokens are in `../styles.css`; the placeholder's `.dialog`
and `.dialog-viewport` there can go once this task styles its own.
