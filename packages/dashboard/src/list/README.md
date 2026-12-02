# list: the list pane

Owned by the list views task (T1304). The middle column on a laptop; on a
phone, the whole screen under the tab bar.

- **Entry point**: `ListPane.ts`, exporting `ListPane` (with its Layers) and
  `ListPaneNoDeps` for tests. App mounts it, keyed by project, with props
  `{ project, view, overlay }`.
- **Owns**: which things each view holds and in what order (`views.ts`),
  the rows, groups, row actions, the Plans tree, and `list.css`.
- **Shared with the shell**: the sidebar and tab bar count each view with
  `viewCount` from `views.ts`, so keep its signature. Its count for Ready is
  this task's to settle (T1310).

## Reading data

- The project's things: the `ThingList` query (`#queries/ThingList`), args
  `{ project }`, already in the placeholder. Turn the result into an index
  with `indexThings(things)` from `#domain/Thing`, which is cached per list.
  The shell invalidates the query when the server's data version changes,
  and the entry keeps its last result while it refetches, so don't reset
  scroll or selection on a new result.
- Where the person is: `reads: { shell: Shell }`, then `h.reads.shell`
  (`thingId` is the selected row, `narrow`, `now` for relative times).

## Asking the shell

Send a `ShellAction` (`#shell/Shell`) from `update`:

- `RequestedSelectThing({ id })` moves the selection, replacing the history
  entry (arrow keys).
- `RequestedOpenThing({ id })` opens a thing as a new history entry (a click;
  on a phone the page covers the list).
- `RequestedOpenGraph({ id })`, `RequestedOpenCapture({ parent })`,
  `RequestedOpenMovePicker({ ids })` open those overlays.

A row can also be a plain link, `projectHref(project, view, id)` from
`../routes.ts`: the Router follows it as a push.

## Keys

Declare them in `keys.ts` with `declareKeys("list", [...])`; help lists them
and a test checks no two bindings that listen together share a press. Listen
in `ListPane` with `keySubscription(ListKeys, props.overlay, (id) => message)`.
Page-scoped keys are ignored while a field has focus or an overlay is open
(`#shell/keys` says the rules).

## Shared pieces

State, labels, the inside cue, reasons, progress: `#domain/Thing`. Times:
`#domain/Time`. Actors: `#domain/Actor`. Glyphs and view functions:
`#components/Glyph`, `#components/Thing`. Tokens and shared classes (`.lbl`,
`.cue`, `.badge`, `.strip`, `.pbar`, `.ib`, `.empty`): `../styles.css`.
