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
