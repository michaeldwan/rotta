import { For, Show, createEffect, createMemo, createSignal, onCleanup, onMount } from "solid-js";
import { select } from "d3-selection";
import { zoom as d3zoom, zoomIdentity } from "d3-zoom";
import type { Forest } from "../types";
import {
  buildGraph,
  type ChipShape,
  type CollapsedMembers,
  type GraphModel,
  type GraphNode,
} from "../graph/model";
import { edgePath, type Lane } from "../graph/layout";
import { Overlay } from "./Overlay";
import styles from "./Graph.module.css";

// The focused graph. It answers one question — what is this thing waiting on, what
// is it made of, and what does finishing it release — with three edges, always the
// same three whatever is focused: the parent as a chip above, upstream on the left,
// the containment box in the middle, downstream on the right.
//
// Every coordinate comes from graph/layout.ts (dagre) and every label and glyph
// from graph/model.ts. This file draws boxes at those coordinates and nothing more;
// it derives no geometry of its own, because a hand-placed connector is how the
// lines end up missing the nodes they join.
//
// One node size, two pictures. Both graphs lay out at the same node size and scale
// to fit what they are drawn into — the pane fits the width it has, and `⤢ expand`
// fits an overlay where d3-zoom then takes over for scroll-to-zoom and drag-to-pan.
// What differs is what each one holds, not how big it is drawn: the pane collapses
// finished members to a count and the overlay draws them all (GraphScope in
// graph/model.ts). Scaling alone could not carry both — seventeen finished children
// chained eleven ranks deep is 2460px of lane, which fits a 630px column only at a
// fifth, where a 12.5px title renders at three pixels.
//
// Every sub-component reads through props rather than destructuring: a destructured
// prop silently stops being reactive in Solid.

interface GraphProps {
  // forest is the loaded forest — the graph's only data source. Its nodes arrive
  // with their full edges, so nothing here fetches.
  forest: Forest;
  id: number;
  onNavigate: (id: number) => void;
}

export function Graph(props: GraphProps) {
  const [expanded, setExpanded] = createSignal(false);
  const model = createMemo(() => buildGraph(props.forest, props.id, "pane"));
  // The expanded graph is a different model, not the same one drawn bigger, and it
  // is built only once the overlay is open — laying out every finished member costs
  // a dagre run nobody asked for while the overlay is shut.
  const expandedModel = createMemo(() =>
    expanded() ? buildGraph(props.forest, props.id, "expanded") : null,
  );

  // panelEl is the expanded panel, read to find which overlay this graph sits in
  // (see the Esc handler below).
  let panelEl: HTMLDivElement | undefined;

  // Esc closes the expanded view, the same key that closes every other overlay. The
  // listener is only attached while it is open, and it stops the event so the shell's
  // own Esc handling doesn't also fire.
  //
  // Esc belongs to whichever overlay is on top, and this listener captures on
  // window, so it would otherwise beat one opened over the graph: ⌘K opens the
  // palette from anywhere, and its own Esc handler sits on its input, so expand →
  // ⌘K → Esc closed the graph behind a palette that stayed up. Overlay tags every
  // backdrop with data-overlay and they all share one z-index, so the last one in
  // document order is the one on top — bail unless that is ours.
  createEffect(() => {
    if (!expanded()) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      const overlays = document.querySelectorAll("[data-overlay]");
      const mine = panelEl?.closest("[data-overlay]");
      if (overlays.length > 0 && overlays[overlays.length - 1] !== mine) return;
      e.preventDefault();
      e.stopPropagation();
      setExpanded(false);
    };
    window.addEventListener("keydown", onKeyDown, true);
    onCleanup(() => window.removeEventListener("keydown", onKeyDown, true));
  });

  return (
    // Nothing renders when the loaded forest doesn't hold the focused thing. The
    // forest holds the whole project, so that is a transient — a thing created since
    // the last load — and a placeholder here would only ever flash.
    <Show when={model()}>
      {(m) => (
        <>
          <GraphBody
            model={m()}
            wide={false}
            onNavigate={props.onNavigate}
            onExpand={() => setExpanded(true)}
          />
          <Show when={expandedModel()}>
            {(full) => (
              <Overlay onClose={() => setExpanded(false)}>
                <div class={styles.expandedPanel} ref={panelEl}>
                  <GraphBody
                    model={full()}
                    wide={true}
                    onNavigate={(id) => {
                      setExpanded(false);
                      props.onNavigate(id);
                    }}
                    onClose={() => setExpanded(false)}
                  />
                </div>
              </Overlay>
            )}
          </Show>
        </>
      )}
    </Show>
  );
}

// GraphBody is the graph itself, at one density. Rendered twice — in the pane and
// in the expanded overlay — from the same model.
function GraphBody(props: {
  model: GraphModel;
  wide: boolean;
  onNavigate: (id: number) => void;
  onExpand?: () => void;
  onClose?: () => void;
}) {
  return (
    <section
      classList={{ [styles.graph]: true, [styles.wide]: props.wide }}
      aria-label="what this is made of, what it waits on, and what it releases"
    >
      <div class={styles.topRow}>
        <Show when={props.model.parent}>
          {(parent) => (
            <>
              <span class={styles.topLabel}>parent</span>
              {/* A closed parent recedes and carries its mark, and stays as
                  clickable as a live one: reaching a finished plan from something
                  filed under it is the whole point of drawing it here. */}
              <button
                type="button"
                classList={{
                  [styles.parentChip]: true,
                  [styles.dimmed]: parent().terminal != null,
                }}
                onClick={() => props.onNavigate(parent().id)}
                title={parent().title}
              >
                <span class={styles.parentMark} aria-hidden="true" />
                <span
                  classList={{
                    [styles.parentTitle]: true,
                    [styles.struck]: parent().terminal?.word === "canceled",
                  }}
                >
                  {parent().title}
                </span>
                <Show when={parent().terminal}>
                  {(mark) => (
                    <span
                      class={styles.parentState}
                      role="img"
                      aria-label={mark().word}
                      title={mark().word}
                    >
                      {mark().glyph}
                    </span>
                  )}
                </Show>
                <span class={styles.jump} aria-hidden="true">
                  ↗
                </span>
              </button>
            </>
          )}
        </Show>
        <span class={styles.rule} />
        <Show when={props.onExpand}>
          <button type="button" class={styles.chromeButton} onClick={() => props.onExpand?.()}>
            ⤢ expand
          </button>
        </Show>
        <Show when={props.onClose}>
          <button type="button" class={styles.chromeButton} onClick={() => props.onClose?.()}>
            ✕ close
          </button>
        </Show>
      </div>

      {/* overflow-x lives here so a terminal node can never hang half-clipped at
          the pane edge — it scrolls instead. */}
      <div class={styles.lane}>
        <Show when={props.model.upstream.length > 0}>
          <Flank nodes={props.model.upstream} onNavigate={props.onNavigate} />
          <span class={styles.chevron} aria-hidden="true">
            ›
          </span>
        </Show>
        <Box
          model={props.model}
          wide={props.wide}
          onNavigate={props.onNavigate}
          onExpand={props.onExpand}
        />
        <Show when={props.model.downstream.length > 0}>
          <span class={styles.chevron} aria-hidden="true">
            ›
          </span>
          <Flank nodes={props.model.downstream} onNavigate={props.onNavigate} />
        </Show>
      </div>
    </section>
  );
}

// Flank is an upstream or downstream column, outside the box. Position carries
// direction — left is what this waits on, right is what it releases — so there are
// no axis labels, just the faint chevron the caller draws on the boundary.
function Flank(props: { nodes: GraphNode[]; onNavigate: (id: number) => void }) {
  return (
    <div class={styles.flank}>
      <For each={props.nodes}>
        {(node) => <NodeBox node={node} onNavigate={props.onNavigate} />}
      </For>
    </div>
  );
}

// Box is the containment box: the label as an in-flow first child, then the laid-out
// lane drawn as one SVG.
function Box(props: {
  model: GraphModel;
  wide: boolean;
  onNavigate: (id: number) => void;
  onExpand?: () => void;
}) {
  const box = () => props.model.box;
  const byID = createMemo(() => new Map(box().members.map((n) => [n.id, n])));
  return (
    <div classList={{ [styles.box]: true, [styles.bare]: box().kind === "none" }}>
      <Show when={box().label}>
        <Show when={box().link} fallback={<span class={styles.boxLabel}>{box().label}</span>}>
          {(link) => (
            <button
              type="button"
              class={styles.boxLabelLink}
              onClick={() => props.onNavigate(link())}
            >
              {box().label}
            </button>
          )}
        </Show>
      </Show>
      <Show when={box().empty}>
        <div class={styles.emptyLane}>nothing filed yet</div>
      </Show>
      <Show when={box().lane.nodes.length > 0}>
        <LaneCanvas
          lane={box().lane}
          nodeFor={(id) => byID().get(id)}
          interactive={props.wide}
          onNavigate={props.onNavigate}
        />
      </Show>
      <Show when={box().collapsed}>
        {(c) => <CollapsedRow counts={c()} onExpand={props.onExpand} />}
      </Show>
    </div>
  );
}

// CollapsedRow stands where the pane's finished members would have been drawn. It
// is a row inside the box rather than a node in the lane: they have no sequence
// left worth placing — the order between two finished things is not something
// anyone needs — so giving them ranks is what cost the width in the first place.
//
// It opens the expanded graph, where every one of them is drawn. That, the detail
// rail's `children` block, and the parent chip are three separate ways back to
// finished work, which is the point: a thing that closes should not become hard to
// find.
function CollapsedRow(props: { counts: CollapsedMembers; onExpand?: () => void }) {
  // The two words are only both drawn when both counts are non-zero. `12 done` says
  // more than `12 finished` and `12 done · 0 canceled` says less than either.
  const words = () => {
    const c = props.counts;
    const parts: string[] = [];
    if (c.done > 0) parts.push(`${c.done} done`);
    if (c.canceled > 0) parts.push(`${c.canceled} canceled`);
    return parts.join(" · ");
  };
  return (
    // The fallback is unreached today: a box only carries a collapsed count when it
    // was built at `pane`, and the only pane-scoped body is passed an onExpand. It
    // draws the same row without the affordance rather than dropping the count.
    <Show when={props.onExpand} fallback={<div class={styles.collapsedRow}>{words()}</div>}>
      <button
        type="button"
        class={styles.collapsedRow}
        onClick={() => props.onExpand?.()}
        title="open the expanded graph, which draws these"
      >
        <span class={styles.collapsedCount}>{words()}</span>
        <span class={styles.collapsedHint} aria-hidden="true">
          ⤢
        </span>
      </button>
    </Show>
  );
}

// CHIP_BLEED is how far outside its node a corner chip reaches. A foreignObject
// clips its contents to its own rect, so each node's is inset by this much on every
// side and the chip's overhang lands inside the rect rather than being shaved off.
const CHIP_BLEED = 9;

// LaneCanvas draws the lane: one SVG in the lane's own coordinate space, edges as
// paths underneath and each node as HTML inside a foreignObject on top. The nodes
// stay the same CSS cards they are everywhere else — that is the whole reason for
// foreignObject over drawing them as SVG shapes, and it is how Dagster renders its
// asset graph for the same reason.
//
// Two modes, one geometry. In the pane the lane is scaled to fit the width it has
// and the SVG stands exactly as tall as that leaves it, so the graph never scrolls
// sideways and never clips: it gets smaller. Expanded, the same lane starts at its
// fit-to-box scale and d3-zoom takes over for scroll-to-zoom and drag-to-pan.
//
// The scale is never above 1. A four-node plan blown up to fill a 900px pane would
// draw a 12.5px title at 30px and read as a mistake.
function LaneCanvas(props: {
  lane: Lane;
  nodeFor: (id: number) => GraphNode | undefined;
  interactive: boolean;
  onNavigate: (id: number) => void;
}) {
  let frameEl: HTMLDivElement | undefined;
  let svgEl: SVGSVGElement | undefined;

  // frameWidth is the width available to draw into, tracked because it is the only
  // input to the fit that isn't in the model. 0 until the first measurement, which
  // is why fit() falls back to 1 rather than dividing by it.
  const [frameWidth, setFrameWidth] = createSignal(0);

  onMount(() => {
    if (!frameEl) return;
    const observer = new ResizeObserver((entries) => {
      for (const entry of entries) setFrameWidth(entry.contentRect.width);
    });
    observer.observe(frameEl);
    setFrameWidth(frameEl.clientWidth);
    onCleanup(() => observer.disconnect());
  });

  // The drawn area is the lane plus the bleed a corner chip needs on every side. The
  // chips overhang their nodes, so a node on the lane's own edge reaches CHIP_BLEED
  // past it, and the drawing has to start that far out or the chip is off the canvas.
  const drawnWidth = () => props.lane.width + CHIP_BLEED * 2;
  const drawnHeight = () => props.lane.height + CHIP_BLEED * 2;

  // fit is the scale that puts the whole drawn area inside the frame. In the pane
  // only the width can bind — the canvas takes whatever height the fit leaves, and
  // the document scrolls it. Expanded, the frame has a fixed height too, so both bind.
  const fit = () => {
    const w = frameWidth();
    if (!w || drawnWidth() <= 0) return 1;
    const byWidth = w / drawnWidth();
    if (!props.interactive) return Math.min(1, byWidth);
    const h = frameEl?.clientHeight ?? 0;
    const byHeight = h && drawnHeight() > 0 ? h / drawnHeight() : byWidth;
    return Math.min(1, byWidth, byHeight);
  };

  // The SVG is always drawn at the lane's own size and scaled by a CSS transform on
  // the element. Never by the viewBox — neither engine applies a viewBox scale to the
  // HTML inside a foreignObject at paint time, so the edges came out correctly scaled
  // while every node painted full size and spilled down the page. Chrome only looked
  // right because clipping hid the escapees; WebKit drew them.
  //
  // A transform doesn't affect layout, so the element is taken out of flow and the
  // frame is given the scaled height instead (see .canvas). Otherwise the SVG's
  // natural 1794px would size the column and put the pane back into overflow.
  const scaledTransform = () => `scale(${fit()})`;
  const frameHeight = () => (props.interactive ? undefined : `${drawnHeight() * fit()}px`);

  createEffect(() => {
    if (!props.interactive || !svgEl || !frameEl) return;
    const el = svgEl;
    const behavior = d3zoom<HTMLDivElement, unknown>()
      .scaleExtent([0.2, 2])
      // Written as CSS rather than handed to the transform attribute, for the same
      // reason the fit is: an SVG transform would not reach the foreignObjects.
      // d3's own toString() is SVG syntax (`translate(3,4)`), which CSS rejects for
      // having no units, so the string is built here.
      .on("zoom", (event) => {
        const t = event.transform;
        el.style.transform = `translate(${t.x}px, ${t.y}px) scale(${t.k})`;
      });
    // The behavior listens on the frame, not on the element it moves: the frame is
    // the fixed viewport, so pointer coordinates stay in one space while the thing
    // being transformed moves underneath.
    const frame = select(frameEl);
    frame.call(behavior);
    // Centre the fitted drawing, and hand d3-zoom that as its starting transform
    // rather than setting the style directly — otherwise the first scroll snaps back
    // to identity, because the behavior would still believe nothing had moved.
    const s = fit();
    const x = Math.max(0, ((frameEl.clientWidth ?? 0) - drawnWidth() * s) / 2);
    const y = Math.max(0, ((frameEl.clientHeight ?? 0) - drawnHeight() * s) / 2);
    frame.call(behavior.transform, zoomIdentity.translate(x, y).scale(s));
    onCleanup(() => frame.on(".zoom", null));
  });

  return (
    <div
      classList={{ [styles.canvas]: true, [styles.canvasInteractive]: props.interactive }}
      style={{ height: frameHeight() }}
      ref={frameEl}
    >
      <svg
        ref={svgEl}
        class={styles.svg}
        width={drawnWidth()}
        height={drawnHeight()}
        viewBox={`${-CHIP_BLEED} ${-CHIP_BLEED} ${drawnWidth()} ${drawnHeight()}`}
        style={{ transform: props.interactive ? undefined : scaledTransform() }}
      >
        <g>
          <For each={props.lane.edges}>
            {(edge) => <path class={styles.edge} d={edgePath(edge.points)} />}
          </For>
          <For each={props.lane.nodes}>
            {(placed) => (
              <Show when={props.nodeFor(placed.id)}>
                {(node) => (
                  <foreignObject
                    x={placed.x - CHIP_BLEED}
                    y={placed.y - CHIP_BLEED}
                    width={placed.width + CHIP_BLEED * 2}
                    height={placed.height + CHIP_BLEED * 2}
                  >
                    <div class={styles.nodeSlot}>
                      <NodeBox node={node()} onNavigate={props.onNavigate} />
                    </div>
                  </foreignObject>
                )}
              </Show>
            )}
          </For>
        </g>
      </svg>
    </div>
  );
}

// GraphNodeCard draws one node outside any lane, on the graph's own surface — the
// specimen sheet's entry into the same renderer the graph uses, so a node cannot be
// drawn one way here and another there. The wrapper is what carries the density
// custom properties the node reads.
export function GraphNodeCard(props: { node: GraphNode }) {
  return (
    <div class={styles.graph}>
      <NodeBox node={props.node} onNavigate={() => undefined} />
    </div>
  );
}

// NodeBox is one node. The title clips to the height the extras leave it (the model
// derived it), and the node itself must never set overflow: hidden — that would
// slice the corner chip, which overhangs on purpose so it reads as a break in the
// border rather than a sticker.
function NodeBox(props: { node: GraphNode; onNavigate: (id: number) => void }) {
  const node = () => props.node;
  return (
    <button
      type="button"
      classList={{
        [styles.node]: true,
        [styles[`tone-${node().tone}`]]: true,
        [styles.dimmed]: node().dimmed,
        [styles.focused]: node().focused,
      }}
      style={{ "--title-h": `${node().titleHeight}px`, "--title-lines": `${node().titleLines}` }}
      title={node().title}
      onClick={() => props.onNavigate(node().id)}
    >
      <Show when={node().chip}>{(chip) => <Chip chip={chip()} />}</Show>
      <span classList={{ [styles.nodeTitle]: true, [styles.struck]: node().struck }}>
        {node().title}
      </span>
      <Show when={node().strip}>
        {(strip) => (
          <span class={styles.strip}>
            <span class={styles.segments} aria-hidden="true">
              <For each={strip().filled}>
                {(filled) => (
                  <span classList={{ [styles.segment]: true, [styles.segmentFilled]: filled }} />
                )}
              </For>
            </span>
            <span class={styles.stripCount}>
              {strip().done}/{strip().total}
            </span>
          </span>
        )}
      </Show>
      <Show when={node().meta}>
        {(meta) => (
          <span
            classList={{
              [styles.meta]: true,
              [styles[`meta-${meta().tone}`]]: true,
              "not-wired": meta().hatched,
            }}
            /* The line is one row by construction, so at the in-pane density a
               longer phrase ellipsises; the title carries it whole there, and the
               expanded density has the room to show it outright. */
            title={meta().text}
          >
            {meta().text}
          </span>
        )}
      </Show>
    </button>
  );
}

// chipClasses is the shape-to-class decision, pulled out of the component so it can
// be asserted directly rather than through a rendered className: `.chip` is always
// on, and a shape only adds its own class when it modifies the base ring (`circle`
// has no rule of its own, so it adds nothing).
export function chipClasses(shape: ChipShape): Record<string, boolean> {
  const list: Record<string, boolean> = { [styles.chip]: true };
  const shapeClass = styles[`chip-${shape}`];
  if (shapeClass) list[shapeClass] = true;
  return list;
}

// Chip is the corner chip, and the graph's only teaching surface: hovering it names
// the state in the model's own word, the same word the list markers use. Without
// that the glyph vocabulary is unreadable to anyone who has not read the spec.
function Chip(props: { chip: NonNullable<GraphNode["chip"]> }) {
  const chip = () => props.chip;
  // A shape only carries a class when it modifies the base ring: `.chip` is already
  // the circle, so ChipShape's "circle" has no rule. `chipClasses` skips a shape with
  // no rule so the classList object it builds stays honest about which classes are
  // actually in play, rather than relying on Solid's classList runtime (which already
  // discards an `undefined`-keyed entry) to paper over an unnamed one.
  const classes = () => chipClasses(chip().shape);
  return (
    <span classList={classes()} role="img" aria-label={chip().word} title={chip().word}>
      <Show when={chip().pulse} fallback={chip().glyph}>
        <span class={`${styles.chipDot} live-dot`} />
      </Show>
    </span>
  );
}
