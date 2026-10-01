import { For, Show, createEffect } from "solid-js";
import type { WorkRow } from "../forest";
import { SEGMENT_COLOR } from "../forest";
import { MARKER_COLOR } from "../state";
import { formatAge } from "../time";
import styles from "./WorkList.module.css";

interface WorkListProps {
  rows: WorkRow[];
  // selID is the focused thing, undefined for no selection.
  selID: number | undefined;
  // clock is the shell's 30s redraw tick, read so the relative times advance
  // while the data itself is unchanged.
  clock: number;
  onSelect: (id: number) => void;
}

// WorkList is the left pane: one ranked list of live work, most actionable first.
// The order is the server's (packages/core/src/model/forest.ts) and is rendered as
// received. Two silhouettes carry type without a label — both are two-line cards,
// and a plan is set in serif with a state marker and a progress strip where a note
// is set in the UI face with neither. Neither prints the word for its own type: the
// list holds plans and notes only and the plans come first, so "PLAN" was true of
// every row it appeared on and told you nothing about the row you were reading.
//
// A plan's live child plans are always drawn, indented under it. Its tasks and
// notes are not drawn at any depth: they stay in the progress strip and the graph.
// A click here only reports the id.
//
// Every sub-component here reads through props rather than destructuring: a
// destructured prop silently stops being reactive in Solid, which is exactly the
// failure the component tests guard.

export function WorkList(props: WorkListProps) {
  let listEl: HTMLDivElement | undefined;

  // The last id this effect actually scrolled to. It is what lets the effect track
  // props.rows without a background poll yanking the scroll: a reload that leaves
  // the selection where it was re-runs the effect, sees the id it already scrolled
  // to, and does nothing.
  let scrolledTo: number | undefined;

  // Keep the selected row scrolled into view, and keep the focus ring on it. props.rows
  // is tracked because a deep-linked selection has no row to find on first paint — the
  // forest fetch is async, so the list is empty and the row arrives later without
  // props.selID ever changing. A failed lookup leaves scrolledTo alone, so the attempt
  // repeats on the load that brings the row in.
  createEffect(() => {
    void props.rows;
    const id = props.selID;
    if (!listEl || id === undefined || id === scrolledTo) return;
    // The last match, not the first: child_of allows a thing more than one parent,
    // so a plan under two live plans gets a row beneath each of them, both carrying
    // the same data-id. resolveRowIndex — which is what put the cursor here — scans
    // from the end and lands on the last of them, and a querySelector taking the
    // first would scroll and focus a different row than the one the cursor is on.
    const matches = listEl.querySelectorAll<HTMLElement>(`[data-id="${id}"]`);
    const row = matches[matches.length - 1];
    if (!row) return;
    row.scrollIntoView({ block: "nearest" });
    // Focus follows the selection, but only when focus is already inside the list.
    // Clicking a row leaves the browser's focus on it while the arrow keys move the
    // selection off it, so the row you clicked kept a focus ring several rows behind
    // the cursor. Moving focus with the selection also keeps a screen reader on the
    // row the cursor is on. The guard is what stops it stealing focus from the
    // palette or the detail pane, which change the selection without the list ever
    // being the thing you were typing in.
    if (listEl.contains(document.activeElement)) row.focus({ preventScroll: true });
    scrolledTo = id;
  });

  // The heading a row starts, if it starts one: the first row of the list, and any
  // row whose kind differs from the one above it. It names the seam the server's
  // order already produces — nothing here groups or re-sorts to create one. Written
  // as a transition rather than as "notes begin at index N" so that an order which
  // ever interleaves the two shows what it actually is instead of putting one
  // heading over a mixed run.
  const headingAt = (i: number): string | null => {
    const kind = (row: WorkRow) => (row.thing.type === "note" ? "Notes" : "Plans");
    const here = props.rows[i];
    if (!here) return null;
    if (i === 0) return kind(here);
    return kind(props.rows[i - 1]) === kind(here) ? null : kind(here);
  };

  return (
    <div class={styles.list} ref={listEl}>
      <For each={props.rows} fallback={<div class={styles.empty}>nothing live here</div>}>
        {(row, i) => (
          <>
            <Show when={headingAt(i())}>
              {(heading) => <span class={styles.sectionHead}>{heading()}</span>}
            </Show>
            <button
              type="button"
              data-id={row.thing.id}
              classList={{ [styles.row]: true, [styles.selected]: row.thing.id === props.selID }}
              style={{ "--marker-color": `var(${MARKER_COLOR[row.state.marker]})` }}
              aria-current={row.thing.id === props.selID ? "true" : undefined}
              onClick={() => props.onSelect(row.thing.id)}
            >
              {/* The indent, drawn as `tree`'s connectors rather than left as blank
                margin — one column per level, the last one elbowing into the row.
                Columns are spans styled with borders, not box-drawing characters:
                the bundled mono font is a latin subset and would fall back to
                whatever the OS has for U+2500, which is how you get a rail that
                doesn't line up with itself. */}
              <For each={row.nesting}>
                {(more, i) => (
                  <span
                    aria-hidden="true"
                    classList={{
                      [styles.guide]: true,
                      // The row's own column elbows in; every column before it is an
                      // ancestor's, and only carries a line while that ancestor has
                      // work left below.
                      [styles.guideJoin]: i() === row.nesting.length - 1 && more,
                      [styles.guideEnd]: i() === row.nesting.length - 1 && !more,
                      [styles.guideThrough]: i() < row.nesting.length - 1 && more,
                    }}
                  />
                )}
              </For>
              {row.thing.type === "note" ? (
                <NoteRow row={row} clock={props.clock} />
              ) : (
                <PlanCard row={row} clock={props.clock} />
              )}
            </button>
          </>
        )}
      </For>
    </div>
  );
}

// PlanCard is the card silhouette: a serif title on its own line, then one meta
// line — marker, subtype, the child progress strip, and the subtree's last
// activity at the right. Anything that isn't a note renders this way — the model
// keeps tasks off the root, but a card is still the truth if one ever appears.
//
// Two lines, not three. The old card put the type word and the marker on a line
// above the title and the strip and the time on a line below it, spending two full
// line-heights to place four short mono labels. The marker leads the one meta line
// now, so the state words stack in a fixed left column the eye can run down.
//
// The strip has no caption. "2 done · 4 blocked" said exactly what the segments
// beside it already said, and on a plan with a subtype and ten children the two of
// them together pushed the time off the card.
//
// The title keeps the full width of the card. Putting the marker beside it instead
// looked tighter and read worse — every title lost the marker's width on every one
// of its lines, so titles that had fitted on two lines took three.
//
// Depth changes nothing here. A nested row was a single dimmer line for a while,
// back when the indent alone had to carry the nesting; the connectors say it now,
// so a subplan can be the same card as its parent and stop hiding its own state,
// subtype and last activity.
function PlanCard(props: { row: WorkRow; clock: number }) {
  const when = () => {
    void props.clock; // the redraw tick: advance the relative label without a reload
    return formatAge(props.row.lastTouchedMS);
  };
  const hasStrip = () => props.row.segments.length > 0;
  // Attention-worthy rows carry the brighter title: something in here is waiting on
  // you, or there is work to pick up. A claimed or blocked row has nothing for you
  // to do, so it reads one step down.
  const attention = () =>
    props.row.state.marker === "reviewable" || props.row.state.marker === "ready";
  return (
    // Everything inside the row button is a span: a button may only contain
    // phrasing content, and the layout is CSS either way.
    <span class={styles.card}>
      <span class={styles.cardBody}>
        <span classList={{ [styles.cardTitle]: true, [styles.cardTitleAttention]: attention() }}>
          {props.row.thing.title}
        </span>
        <span class={styles.metaLine}>
          <StateMarkerLabel row={props.row} />
          <Show when={props.row.thing.subtype}>
            {(subtype) => <span class={styles.chip}>{subtype()}</span>}
          </Show>
          <Show when={hasStrip()}>
            <Strip row={props.row} />
          </Show>
          <span class={styles.when}>{when()}</span>
        </span>
      </span>
    </span>
  );
}

// Strip is the progress bar: one segment per live direct child, coloured by that
// child's own composed marker.
function Strip(props: { row: WorkRow }) {
  return (
    <span
      class={styles.strip}
      style={{ "--segments": props.row.segments.length }}
      aria-hidden="true"
    >
      <For each={props.row.segments}>
        {(segment) => (
          <span
            classList={{ [styles.segment]: true, [styles.segmentDone]: segment.kind === "done" }}
            style={{ "--segment-color": `var(${SEGMENT_COLOR[segment.kind]})` }}
          />
        )}
      </For>
    </span>
  );
}

// StateMarkerLabel is the composed state: one word from the model's own
// vocabulary, plus the pulsing dot when an agent holds a claim anywhere in the
// row's subtree.
function StateMarkerLabel(props: { row: WorkRow }) {
  return (
    <span class={styles.marker}>
      {props.row.state.marker}
      <Show when={props.row.state.claimed}>
        <span
          class={`${styles.claimDot} live-dot`}
          role="img"
          aria-label="an agent holds a claim in here"
          title="an agent holds a claim in here"
        />
      </Show>
    </span>
  );
}

// NoteRow is the note silhouette — the same two-line shape as a plan card, with a
// note's own facts on it: the title, then a meta line of the staleness flag, the
// subtype and how long it has sat.
//
// A note carries no state marker: it is not work, so "pickable" and "waiting on
// you" don't apply to it. Staleness takes the marker's place at the head of the
// meta line, because it is the one thing that says whether to still care.
//
// What separates it from a plan is now the type family and the missing marker and
// strip, not a leading dash and italics. The dash marked a type the list only has
// two of, in a row that already looked nothing like a plan; the italic was on the
// one part of the row you actually have to read.
function NoteRow(props: { row: WorkRow; clock: number }) {
  const when = () => {
    void props.clock; // the redraw tick: advance the relative label without a reload
    return formatAge(props.row.lastTouchedMS);
  };
  return (
    <span class={styles.card}>
      <span class={styles.cardBody}>
        <span class={styles.noteTitle}>{props.row.thing.title}</span>
        <span class={styles.metaLine}>
          <Show when={props.row.thing.stale}>
            <span class={styles.stale} title="not updated in over 14 days">
              stale
            </span>
          </Show>
          <Show when={props.row.thing.subtype}>
            {(subtype) => <span class={styles.chip}>{subtype()}</span>}
          </Show>
          <span class={styles.when}>{when()}</span>
        </span>
      </span>
    </span>
  );
}
