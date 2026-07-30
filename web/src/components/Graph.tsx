import { For, Show, createEffect, createMemo, createSignal, onCleanup } from "solid-js";
import type { Forest } from "../types.gen";
import { buildGraph, type ChipShape, type GraphModel, type GraphNode } from "../graph/model";
import type { Connector, ConnectorGroup } from "../graph/layout";
import { Overlay } from "./Overlay";
import styles from "./Graph.module.css";

// The focused graph. It answers one question — what is this thing waiting on, what
// is it made of, and what does finishing it release — with three edges, always the
// same three whatever is focused: the parent as a chip above, upstream on the left,
// the containment box in the middle, downstream on the right.
//
// Every coordinate comes from graph/layout.ts and every label and glyph from
// graph/model.ts. This file draws boxes at those coordinates and nothing more; it
// derives no geometry of its own, because a hand-placed connector stub is how the
// lines end up missing the nodes they join.
//
// Two densities. The in-pane one fits the detail pane's ~700px budget; `⤢ expand`
// opens the same graph in an overlay at the wide treatment (screen 7b), where a
// seven-task plan with three parallel branches is legible. The model is identical —
// only the node widths change, and they change in CSS.
//
// Every sub-component reads through props rather than destructuring: a destructured
// prop silently stops being reactive in Solid.

interface GraphProps {
  // forest is the loaded forest — the graph's only data source. Its nodes arrive
  // with their full edges, so nothing here fetches.
  forest: Forest;
  id: string;
  onNavigate: (id: string) => void;
}

export function Graph(props: GraphProps) {
  const model = createMemo(() => buildGraph(props.forest, props.id));
  const [expanded, setExpanded] = createSignal(false);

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
    // Nothing renders when the loaded forest doesn't hold the focused thing. That is a
    // transient — the forest is [] for the moment after a scope change, and the
    // canonical /thing/<id> entry resolves a thing into the scope whose forest holds it
    // — so a placeholder here would only ever flash.
    <Show when={model()}>
      {(m) => (
        <>
          <GraphBody model={m()} wide={false} onNavigate={props.onNavigate} onExpand={() => setExpanded(true)} />
          <Show when={expanded()}>
            <Overlay onClose={() => setExpanded(false)}>
              <div class={styles.expandedPanel} ref={panelEl}>
                <GraphBody
                  model={m()}
                  wide={true}
                  onNavigate={(id) => {
                    setExpanded(false);
                    props.onNavigate(id);
                  }}
                  onClose={() => setExpanded(false)}
                />
              </div>
            </Overlay>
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
  onNavigate: (id: string) => void;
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
                classList={{ [styles.parentChip]: true, [styles.dimmed]: parent().terminal != null }}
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
                    <span class={styles.parentState} role="img" aria-label={mark().word} title={mark().word}>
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
        <Box model={props.model} onNavigate={props.onNavigate} />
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
function Flank(props: { nodes: GraphNode[]; onNavigate: (id: string) => void }) {
  return (
    <div class={styles.flank}>
      <For each={props.nodes}>{(node) => <NodeBox node={node} onNavigate={props.onNavigate} />}</For>
    </div>
  );
}

// Box is the containment box: the label as an in-flow first child (never absolutely
// positioned with a negative offset, which the scroll container would clip), then
// the lane's columns with a connector in every gutter that carries an edge.
function Box(props: { model: GraphModel; onNavigate: (id: string) => void }) {
  const box = () => props.model.box;
  const byID = createMemo(() => new Map(box().members.map((n) => [n.id, n])));
  const connectorAt = (index: number) => box().lane.connectors.find((c) => c.index === index);
  return (
    <div classList={{ [styles.box]: true, [styles.bare]: box().kind === "none" }}>
      <Show when={box().label}>
        <Show when={box().link} fallback={<span class={styles.boxLabel}>{box().label}</span>}>
          {(link) => (
            <button type="button" class={styles.boxLabelLink} onClick={() => props.onNavigate(link())}>
              {box().label}
            </button>
          )}
        </Show>
      </Show>
      <Show when={box().empty}>
        <div class={styles.emptyLane}>nothing filed yet</div>
      </Show>
      <div class={styles.columns} style={{ "--track": `${box().lane.track}px` }}>
        <For each={box().lane.columns}>
          {(column, index) => (
            <>
              <div class={styles.column}>
                <For each={column}>
                  {(id) => (
                    <Show when={byID().get(id)}>
                      {(node) => <NodeBox node={node()} onNavigate={props.onNavigate} />}
                    </Show>
                  )}
                </For>
              </div>
              <Show when={connectorAt(index())}>
                {(connector) => <ConnectorColumn connector={connector()} />}
              </Show>
            </>
          )}
        </For>
      </div>
    </div>
  );
}

// ConnectorColumn draws one gutter: one group per connected component of edges
// crossing it, each with its own stubs and trunk at its own x. Two groups that
// share no edge never share a line — that is the property this file exists to
// keep true, and every coordinate here is one layout.ts already computed
// against the same track the columns are centred in.
function ConnectorColumn(props: { connector: Connector }) {
  return (
    <div class={styles.connector} style={{ "--connector-w": `${props.connector.width}px` }} aria-hidden="true">
      <For each={props.connector.groups}>
        {(group) => <ConnectorGroupLines group={group} width={props.connector.width} />}
      </For>
    </div>
  );
}

// ConnectorGroupLines draws one group's stubs and trunk. A left stub runs from
// the column edge to the group's own trunkX, and a right stub runs from trunkX
// to the gutter's far edge — so the non-overlapping case, where every group
// shares slot 0, reproduces the single-line geometry exactly, and an
// overlapping group's stubs are visibly longer or shorter as they reach past or
// stop short of another group's line.
function ConnectorGroupLines(props: { group: ConnectorGroup; width: number }) {
  const trunkX = () => props.group.trunkX;
  const rightWidth = () => props.width - props.group.trunkX;
  return (
    <>
      <For each={props.group.leftStubs}>
        {(top) => <span class={styles.stub} style={{ left: "0", top: `${top}px`, width: `${trunkX()}px` }} />}
      </For>
      <Show when={props.group.trunk}>
        {(trunk) => (
          <span
            class={styles.trunk}
            style={{ left: `${trunkX()}px`, top: `${trunk().top}px`, height: `${trunk().height}px` }}
          />
        )}
      </Show>
      <For each={props.group.rightStubs}>
        {(top) => (
          <span
            class={styles.stub}
            style={{ left: `${trunkX()}px`, top: `${top}px`, width: `${rightWidth()}px` }}
          />
        )}
      </For>
    </>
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
function NodeBox(props: { node: GraphNode; onNavigate: (id: string) => void }) {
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
      style={{ "--title-h": `${node().titleHeight}px` }}
      title={node().title}
      onClick={() => props.onNavigate(node().id)}
    >
      <Show when={node().chip}>{(chip) => <Chip chip={chip()} />}</Show>
      <span classList={{ [styles.nodeTitle]: true, [styles.struck]: node().struck }}>{node().title}</span>
      <Show when={node().strip}>
        {(strip) => (
          <span class={styles.strip}>
            <span class={styles.segments} aria-hidden="true">
              <For each={strip().filled}>
                {(filled) => <span classList={{ [styles.segment]: true, [styles.segmentFilled]: filled }} />}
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
    <span
      classList={classes()}
      role="img"
      aria-label={chip().word}
      title={chip().word}
    >
      <Show when={chip().pulse} fallback={chip().glyph}>
        <span class={`${styles.chipDot} live-dot`} />
      </Show>
    </span>
  );
}
