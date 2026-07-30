import { For, Show, createEffect } from "solid-js";
import type { WorkRow } from "../forest";
import { SEGMENT_COLOR } from "../forest";
import { MARKER_COLOR } from "../state";
import { daysSince, formatEpochMS } from "../time";
import styles from "./WorkList.module.css";

interface WorkListProps {
  rows: WorkRow[];
  selID: string;
  // clock is the shell's 30s redraw tick, read so the relative times advance
  // while the data itself is unchanged.
  clock: number;
  onSelect: (id: string) => void;
}

// WorkList is the left pane: one ranked list of live work, most actionable first.
// The order is the server's (internal/view/forest.go) and is rendered as
// received. Two silhouettes carry type without a label — a plan is a card, a note
// is a single line — and no children are drawn: a plan's subtree is represented by
// its progress strip and reached by focusing it.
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
  let scrolledTo: string | undefined;

  // Keep the selected row scrolled into view. props.rows is tracked because a
  // deep-linked selection has no row to find on first paint — the forest fetch is
  // async, so the list is empty and the row arrives later without props.selID ever
  // changing. A failed lookup leaves scrolledTo alone, so the attempt repeats on
  // the load that brings the row in.
  createEffect(() => {
    void props.rows;
    const id = props.selID;
    if (!listEl || !id || id === scrolledTo) return;
    const row = listEl.querySelector<HTMLElement>(`[data-id="${CSS.escape(id)}"]`);
    if (!row) return;
    row.scrollIntoView({ block: "nearest" });
    scrolledTo = id;
  });

  return (
    <div class={styles.list} ref={listEl}>
      <For each={props.rows} fallback={<div class={styles.empty}>nothing live here</div>}>
        {(row) => (
          <button
            type="button"
            data-id={row.thing.id}
            classList={{ [styles.row]: true, [styles.selected]: row.thing.id === props.selID }}
            style={{ "--marker-color": `var(${MARKER_COLOR[row.state.marker]})` }}
            aria-current={row.thing.id === props.selID ? "true" : undefined}
            onClick={() => props.onSelect(row.thing.id)}
          >
            {row.thing.type === "note" ? <NoteRow row={row} /> : <PlanCard row={row} clock={props.clock} />}
          </button>
        )}
      </For>
    </div>
  );
}

// PlanCard is the card silhouette: type square, the type word plus its subtype and
// state marker, a serif title, then the child progress strip with its summary and
// the subtree's last activity. Anything that isn't a note renders this way — the
// model keeps tasks off the root, but a card labelled TASK is still the truth if
// one ever appears.
function PlanCard(props: { row: WorkRow; clock: number }) {
  const when = () => {
    void props.clock; // the redraw tick: advance the relative label without a reload
    return formatEpochMS(props.row.lastTouchedMS);
  };
  // Attention-worthy rows carry the brighter title: something in here is waiting on
  // you, or there is work to pick up. A claimed or blocked row has nothing for you
  // to do, so it reads one step down.
  const attention = () => props.row.state.marker === "reviewable" || props.row.state.marker === "ready";
  return (
    // Everything inside the row button is a span: a button may only contain
    // phrasing content, and the layout is CSS either way.
    <span class={styles.card}>
      <span class={styles.square} aria-hidden="true" />
      <span class={styles.cardBody}>
        <span class={styles.metaLine}>
          <span class={styles.type}>{props.row.thing.type}</span>
          <Show when={props.row.thing.subtype}>{(subtype) => <span class={styles.chip}>{subtype()}</span>}</Show>
          <StateMarkerLabel row={props.row} />
        </span>
        <span classList={{ [styles.cardTitle]: true, [styles.cardTitleAttention]: attention() }}>
          {props.row.thing.title}
        </span>
        {/* Line three: the progress strip and its summary (only when the plan has
            children), then the subtree's last activity, right-aligned. */}
        <span class={styles.progress}>
          <Show when={props.row.segments.length > 0}>
            <span class={styles.strip} style={{ "--segments": props.row.segments.length }} aria-hidden="true">
              <For each={props.row.segments}>
                {(segment) => (
                  <span
                    classList={{ [styles.segment]: true, [styles.segmentDone]: segment.kind === "done" }}
                    style={{ "--segment-color": `var(${SEGMENT_COLOR[segment.kind]})` }}
                  />
                )}
              </For>
            </span>
            <span class={styles.summary}>{props.row.summary}</span>
          </Show>
          <span class={styles.when}>{when()}</span>
        </span>
      </span>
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

// NoteRow is the single-line silhouette. A note carries no state marker — it is
// not work, so "pickable" and "waiting on you" don't apply to it. It shows its own
// subtype and how long it has sat instead.
function NoteRow(props: { row: WorkRow }) {
  return (
    <span class={styles.note}>
      <span class={styles.dash} aria-hidden="true" />
      <span class={styles.noteKind}>{props.row.thing.type}</span>
      <span class={styles.noteTitle}>{props.row.thing.title}</span>
      <span class={styles.noteMeta}>{noteMeta(props.row)}</span>
    </span>
  );
}

// noteMeta is the note row's right-aligned label. It carries the two things that
// help you decide whether to still care about a note — what kind it is, and how long
// it has sat (thing.stale is the server's >14-day flag; the day count comes from
// updated_at). Either part may be absent.
function noteMeta(row: WorkRow): string {
  const parts: string[] = [];
  if (row.thing.subtype) parts.push(row.thing.subtype);
  if (row.thing.stale) parts.push(`stale ${daysSince(row.thing.updated_at)}d`);
  return parts.join(" · ");
}
