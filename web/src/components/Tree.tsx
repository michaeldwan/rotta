import { For, createEffect, on } from "solid-js";
import type { TreeRow } from "../forest";
import { effective, prop, priorityGlyph, priorityToken, progressRollup, freshnessLevel, claimant } from "../forest";
import styles from "./Tree.module.css";

interface TreeProps {
  rows: TreeRow[];
  selID: string;
  // freshSorted holds the distinct lastTouchedMS values across the visible
  // rows, ascending; the freshness rail ranks each row's position within it.
  freshSorted: number[];
  // firstMatchId is the id of the first lens-matched row (search/facet hit). When
  // it changes — a new search resolves — the tree scrolls that hit into view so a
  // match buried under contextual ancestors isn't missed. undefined when no lens
  // is active.
  firstMatchId: string | undefined;
  onSelect: (id: string) => void;
  onToggle: (id: string) => void;
}

const INDENT_PX = 16; // per depth level — tree.go indentPerLevel (4 cols)

// Tree is the left pane: a leading freshness rail plus aligned STATUS · TITLE ·
// PRIORITY · AREA columns, matching internal/tui/tree.go's renderRow. The TUI
// encodes freshness with glyph width + brightness; the browser uses a fixed-width
// color bar shaded by recency (GitHub-blame style) — see --fresh-* in tokens.css.
export function Tree(props: TreeProps) {
  let listEl: HTMLDivElement | undefined;

  // Keep the selected row scrolled into view, mirroring the TUI viewport that
  // follows the cursor. Tracks only props.selID — a background poll that reloads
  // the forest without moving the selection must NOT yank the scroll, so this
  // deliberately does not depend on props.rows.
  createEffect(() => {
    const id = props.selID;
    if (!listEl || !id) return;
    const el = listEl.querySelector<HTMLElement>(`[data-id="${CSS.escape(id)}"]`);
    el?.scrollIntoView({ block: "nearest" });
  });

  // Scroll the first search/facet hit into view when it changes (a new search
  // resolving), so a match that sits under collapsed/contextual ancestors becomes
  // visible. Tracks only firstMatchId — a background poll that leaves the hit set
  // unchanged must not yank the scroll.
  createEffect(
    on(
      () => props.firstMatchId,
      (id) => {
        if (!listEl || !id) return;
        const el = listEl.querySelector<HTMLElement>(`[data-id="${CSS.escape(id)}"]`);
        el?.scrollIntoView({ block: "nearest" });
      },
    ),
  );

  return (
    <div class={styles.list} ref={listEl}>
      <For each={props.rows} fallback={<div class={styles.empty}>(no things)</div>}>
        {(row) => {
          const status = () => effective(row.thing);
          const priority = () => row.thing.priority;
          const area = () => prop(row.thing, "area");
          const who = () => claimant(row.thing);
          const fresh = () => freshnessLevel(row.lastTouchedMS, props.freshSorted);
          return (
            <div
              data-id={row.thing.id}
              classList={{
                [styles.row]: true,
                [styles.selected]: row.thing.id === props.selID,
                [styles.match]: row.isMatch,
              }}
              onClick={() => props.onSelect(row.thing.id)}
            >
              <span
                class={styles.fresh}
                style={{ "background-color": `var(--fresh-${fresh()})` }}
                title={
                  row.lastTouchedMS ? `updated ${new Date(row.lastTouchedMS).toLocaleString()}` : "updated unknown"
                }
              />
              <span
                class={styles.status}
                style={{ "--status-color": `var(--status-${status()})` }}
                title={status()}
              >
                {status()}
              </span>
              <span class={styles.title} style={{ "padding-left": `${row.depth * INDENT_PX}px` }}>
                <span
                  class={styles.twisty}
                  onClick={(e) => {
                    e.stopPropagation();
                    if (row.hasChildren) props.onToggle(row.thing.id);
                  }}
                >
                  {row.hasChildren ? (row.expanded ? "▾" : "▸") : ""}
                </span>
                <span class={styles.titleText}>{row.thing.title}</span>
                {row.hasChildren && (
                  <span class={styles.rollup}>{progressRollup(row.doneDesc, row.totalDesc)}</span>
                )}
                {who() && (
                  <span class={styles.claimant} title={`active — ${who()}`}>
                    {who()}
                  </span>
                )}
              </span>
              {/* The priority column is NOT NULL DEFAULT 0, so every row has a
                  value and renders a direction arrow — there is no unset "—". */}
              <span class={styles.priority} style={{ "--priority-color": `var(--${priorityToken(priority())})` }}>
                {priorityGlyph(priority())}
              </span>
              <span class={styles.area} classList={{ [styles.dim]: !area() }}>
                {area() || "—"}
              </span>
            </div>
          );
        }}
      </For>
    </div>
  );
}
