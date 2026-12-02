# page: the thing page

Owned by the thing page task (T1305). The right column on a laptop; on a
phone it covers the list while a thing is open (the shell adds `.detail` to
`.app`, and `page.css` shows `.back` under 900px).

- **Entry point**: `ThingPage.ts`, exporting `ThingPage` (with its Layers) and
  `ThingPageNoDeps` for tests. App mounts it, keyed by project, with props
  `{ project, thingId, overlay }`; `thingId` is null when nothing is open,
  and while an old id in the URL is being resolved.
- **Owns**: everything in the page (crumbs, title and state, the action bar,
  goals, the work outline, the body, comments, the side facts) and
  `page.css`.

## Reading data

- The open thing: the `ThingDetail` query (`#queries/ThingDetail`), args
  `{ project, ref: String(thingId) }`, already in the placeholder. It
  carries the body, goals, comments and ancestors.
- Everything under it and the outline: the `ThingList` query with
  `indexThings` (`#domain/Thing`), whose `children`, `descendants` and
  `ancestors` answer the tree questions without another read.
- Both refetch when the server's data version changes; entries keep their
  last result while they do.
- Where the person is: `reads: { shell: Shell }`, then `h.reads.shell`
  (`narrow`, `now`).

## Asking the shell

Send a `ShellAction` (`#shell/Shell`) from `update`:
`RequestedCloseThing()` (Back), `RequestedOpenThing({ id })` (a crumb, a
reference in a reason), `RequestedOpenGraph({ id })`,
`RequestedOpenCapture({ parent })`, `RequestedOpenMovePicker({ ids })`.
A reference can also be a link: `projectHref(project, view, id)` from
`../routes.ts`.

Writes (status, goals, comments) come with the write API (T1302); they
aren't shell actions.

## Keys

Declare them in `keys.ts` with `declareKeys("page", [...])` and listen in
`ThingPage` with `keySubscription(PageKeys, props.overlay, (id) => message)`.
See `#shell/keys` for when a key is ignored.

## Shared pieces

`#domain/Thing` (state, reasons with `ReasonPart` references, progress,
goals text), `#domain/Time`, `#domain/Actor`, `#components/Thing`
(`StateBadge`, `InsideCue`, `ReasonText`, `Avatar`, `ActorName`,
`RelativeTime`), `#components/Glyph`. Tokens and shared classes:
`../styles.css`.
