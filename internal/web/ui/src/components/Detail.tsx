import { createResource, Show, For, createMemo } from "solid-js";
import type { Thing } from "../types.gen";
import type { TreeRow } from "../forest";
import { fetchThing } from "../api";
import { prop, progressRollup } from "../forest";
import { formatTime } from "../time";
import { StatusControl } from "./StatusControl";
import styles from "./Detail.module.css";

interface DetailProps {
  id: string;
  // row carries the tree's plan rollup so the progress line matches the tree
  // without a recompute (TUI reuses SelectedProgress the same way).
  row: TreeRow | undefined;
  // clock bumps on the redraw tick so relative timestamps re-render.
  clock: number;
  // version is the applied data_version; it changes on every forest reload, so
  // keying the fetch on it refetches the selected thing when its own fields
  // changed under a held selection — not only when the selection moves
  // (acceptance condition 3: a CLI edit updates the view).
  version: number;
  // onChanged is invoked after a status write so the parent reloads now, letting
  // the optimistic status reconcile with the server value without waiting out the poll.
  onChanged: () => void;
}

// Detail is the right pane: an opinionated view atop the thing's full shape from
// GET /api/things/{id} — outcome headline, state block, conditions, body, edges.
// Mirrors internal/tui/detail.go's section order. The endpoint returns the thing
// with edges but not comments/inherited context (those are not in the read API),
// so the pane shows what the API provides.
export function Detail(props: DetailProps) {
  // A primitive "id@version" key drives the fetch: it changes on a selection move
  // or a data reload, so the resource refetches the selected thing then. An empty
  // id yields a falsy source, so the resource stays unfetched (no "no selection"
  // request). The fetch reads the id back off the key.
  const [thing] = createResource(
    () => (props.id ? `${props.id}@${props.version}` : false),
    (key) => fetchThing(key.slice(0, key.lastIndexOf("@"))),
  );

  return (
    <div class={styles.detail}>
      <Show when={props.id} fallback={<div class={styles.empty}>(no selection)</div>}>
        <Show when={thing()} fallback={<div class={styles.empty}>loading…</div>}>
          {(t) => (
            <DetailBody thing={t()} row={props.row} clock={props.clock} onChanged={props.onChanged} />
          )}
        </Show>
        <Show when={thing.error}>
          <div class={styles.error}>{String(thing.error)}</div>
        </Show>
      </Show>
    </div>
  );
}

function DetailBody(props: {
  thing: Thing;
  row: TreeRow | undefined;
  clock: number;
  onChanged: () => void;
}) {
  const t = () => props.thing;
  const priority = () => prop(t(), "priority");
  const area = () => prop(t(), "area");

  // Re-read on the redraw clock so relative times advance (props.clock is the tick).
  const provenance = createMemo(() => {
    void props.clock;
    const parts: string[] = [];
    if (t().created_at) parts.push(`created  ${formatTime(t().created_at)}`);
    if (t().updated_at) parts.push(`updated  ${formatTime(t().updated_at)}`);
    if (t().updated_by) parts.push(`by  ${t().updated_by}`);
    return parts.join("  ·  ");
  });

  const stateParts = createMemo(() => {
    const parts: { label: string; value: string; cls?: string }[] = [];
    parts.push({ label: "status", value: t().status, cls: `status-${t().status}` });
    if (t().effective_status && t().effective_status !== t().status) {
      parts.push({ label: "effective", value: t().effective_status!, cls: `status-${t().effective_status}` });
    }
    if (priority()) parts.push({ label: "priority", value: priority(), cls: `priority-${priority()}` });
    if (area()) parts.push({ label: "area", value: area() });
    if (props.row?.hasChildren) {
      parts.push({ label: "progress", value: progressRollup(props.row.doneDesc, props.row.totalDesc) });
    }
    return parts;
  });

  return (
    <div class={styles.body}>
      <header class={styles.headline}>
        <Show when={t().outcome?.trim()}>
          <div class={styles.label}>OUTCOME</div>
          <div class={styles.outcome}>{t().outcome}</div>
        </Show>
        <div class={styles.titleText}>{t().title}</div>
        <div class={styles.id}>{t().id}</div>
      </header>

      <section class={styles.state}>
        <div class={styles.stateLine}>
          <For each={stateParts()}>
            {(p, i) => (
              <>
                {i() > 0 && <span class={styles.sep}>·</span>}
                <span class={styles.statePart}>
                  {p.label}:{" "}
                  <span style={p.cls ? { color: `var(--${p.cls})` } : undefined}>{p.value}</span>
                </span>
              </>
            )}
          </For>
        </div>
        <Show when={provenance()}>
          <div class={styles.provenance}>{provenance()}</div>
        </Show>
        <Show when={t().id} keyed>
          {(id) => <StatusControl id={id} current={t().status} onChanged={props.onChanged} />}
        </Show>
        <Show when={t().conditions?.trim()}>
          <div class={styles.label}>CONDITIONS</div>
          <pre class={styles.text}>{t().conditions}</pre>
        </Show>
      </section>

      <section class={styles.section}>
        <Show when={t().body?.trim()} fallback={<div class={styles.dim}>(no body)</div>}>
          <pre class={styles.text}>{t().body}</pre>
        </Show>
      </section>

      <Edges thing={t()} />
    </div>
  );
}

// EdgeRef and EdgeMap name the generated edges shapes so the grouping code reads
// cleanly. NonNullable peels the optional edges container; the byType maps are
// keyed by edge type (child_of, blocks, …) to arrays of refs.
type EdgeMap = NonNullable<NonNullable<Thing["edges"]>["outgoing"]>;
type EdgeRef = EdgeMap[string][number];
type EdgeGroup = { arrow: string; type: string; refs: EdgeRef[] };

function Edges(props: { thing: Thing }) {
  const groups = createMemo<EdgeGroup[]>(() => {
    const out: EdgeGroup[] = [];
    const collect = (arrow: string, byType: EdgeMap | undefined) => {
      for (const type of Object.keys(byType ?? {}).sort()) {
        const refs = [...(byType?.[type] ?? [])].sort((a, b) => (a.id ?? "").localeCompare(b.id ?? ""));
        out.push({ arrow, type, refs });
      }
    };
    collect("→", props.thing.edges?.outgoing);
    collect("←", props.thing.edges?.incoming);
    return out;
  });

  return (
    <Show when={groups().length > 0}>
      <section class={styles.section}>
        <div class={styles.sectionTitle}>Edges</div>
        <For each={groups()}>
          {(g) => (
            <For each={g.refs}>
              {(r) => (
                <div class={styles.edge}>
                  {g.type} {g.arrow} {r.title} <span class={styles.id}>({(r.id ?? "").slice(0, 10)})</span>
                </div>
              )}
            </For>
          )}
        </For>
      </section>
    </Show>
  );
}
