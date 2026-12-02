# graph: the full-screen graph

Owned by the graph task (T1307).

- **Entry point**: `GraphView.ts`, exporting `GraphView`. App loads it with
  `Component.lazy` and mounts it only while the shell's overlay is
  `Graph { id }`, with props `{ project, id, overlay }`: `id` is the thing
  it opened around, or null for every root plan. Nothing else imports this
  directory, so elkjs and the graph's code stay in their own chunk; keep it
  that way (a static import from outside pulls it into the main bundle).
- **Owns**: the layout, drawing, panning and zooming, the peek, and
  `graph.css` (imported by `GraphView.ts`, so it loads with the chunk).
  Provide the graph's own Layers in `GraphView.ts` with `Component.provide`.

## Files

- `model.ts`: what is drawn, from the project's things: the focus (`focusFor`),
  boxes, nodes, the Outside box, routed edges and cross-box curves, the
  related-outside counts, and the hover trace (`traceOf`). Pure; tested in
  `model.test.ts`.
- `geometry.ts`: the layout's Schema, the opening view (fit when readable,
  else a readable zoom on the thing opened from), zoom about a point, and
  edge paths.
- `layout.ts`: the `LayOutGraph` mount. It loads elkjs's API module and its
  worker script (`elkjs/lib/elk-worker.min.js`, a separate asset) on the first
  layout and runs every layout in that Web Worker, so a large plan doesn't
  block the page.
- `viewport.ts`: the `TrackViewport` mount: drag and scroll to pan, pinch and
  Cmd/Ctrl-scroll to zoom, the viewport's size, and the hovered or focused
  node, with a short grace before hover leaves.
- `GraphView.ts`: the component, its Model, messages and view.

With closed things hidden, a closed thing that directly blocks open work in
the graph stays drawn (small, as closed things are), so a `blocks` chain keeps
its upstream end (T970). What blocks that thing isn't kept for it.

## Reading data

The `ThingList` query (`#queries/ThingList`), args `{ project }`, carries
every node: `parent_ids` and `edges` give the edges. `indexThings` from
`#domain/Thing` answers children, descendants and ancestors. It refetches
when the data version changes.

## Asking the shell

Send a `ShellAction` (`#shell/Shell`): `RequestedCloseOverlay()` to close,
`RequestedOpenGraph({ id })` to refocus, `RequestedOpenThing({ id })` to
open a thing, which also closes the graph.

## Keys

Declare them in `keys.ts` with `declareKeys("graph", [...])` and
`scope: "graph"`, so they listen only while the graph is open. Listen in
`GraphView` with `keySubscription(GraphKeys, props.overlay, (id) => message)`.

## Shared pieces

`StatusGlyph` (`#components/Glyph`), state and tone (`#domain/Thing`), the
tokens and `.strip` in `../styles.css`.
