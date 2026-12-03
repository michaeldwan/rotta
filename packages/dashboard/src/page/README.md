# page: the thing page

Owned by the thing page task (T1305). The right column on a laptop; on a
phone it covers the list while a thing is open (the shell adds `.detail` to
`.app`, and `page.css` shows `.back` under 900px).

- **Entry point**: `ThingPage.ts`, exporting `ThingPage` (with its Layers) and
  `ThingPageNoDeps` for tests. App mounts it, keyed by project, with props
  `{ project, thingId, overlay }`; `thingId` is null when nothing is open,
  and while an old id in the URL is being resolved. It draws `ThingArticle`
  keyed by the thing's id, so folds, the filter and a draft start over on
  each thing.
- **Owns**: everything in the page (crumbs, title and state, the action bar,
  goals, the work outline, links, the body, comments) and `page.css`.
- **Files**: `actionBar.ts` decides which bar a thing gets; `outline.ts`
  orders and filters the Work outline and groups Links; `markdown.ts` draws
  Markdown with Effect UI's parser (no HTML reaches the page) and turns
  `R12` and `#12` (and the older `T12`) into links.

## Reading data

- The open thing: the `ThingDetail` query (`#queries/ThingDetail`), args
  `{ project, ref: String(thingId) }`. It carries the body, goals with their
  stamps, comments and ancestors, and the thing's own state and reasons.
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
`RequestedOpenCapture({ parent })`, `RequestedOpenMovePicker({ things })`.
A reference can also be a link: `projectHref(project, view, id)` from
`../routes.ts`.

Writes (status, goals, comments) aren't shell actions. The page's write
buttons (Close plan, Approve and a goal's Approve, Release claim, Reopen,
Make it a task, Cancel, Comment) send the write themselves with `SendWrite`
(`#queries/SendWrite`), naming the status the page shows as `from`, and
report it with `ShellAction.RequestedToast`; a close or cancel offers Undo
(`undoOf` in `#domain/Write`). Make it a task on a note in the inbox opens
the move picker to choose its plan. Copying reports in the toast too.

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
