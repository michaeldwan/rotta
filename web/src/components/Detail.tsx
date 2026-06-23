import { createResource, Show, For, createMemo } from "solid-js";
import type { Thing } from "../types.gen";
import type { TreeRow } from "../forest";
import { fetchThing } from "../api";
import { prop, progressRollup, priorityGlyph, priorityToken } from "../forest";
import { formatTime } from "../time";
import { StatusControl } from "./StatusControl";
import { Markdown } from "./Markdown";
import { shortestPrefixes } from "../shortid";
import styles from "./Detail.module.css";

// shortId looks an id up in the precomputed adaptive-prefix map (the shortest
// prefix unique across the ids shown in this pane). An id absent from the map
// falls back to itself; a missing id renders "".
const shortId = (prefixes: Map<string, string>, id: string | undefined) =>
  id == null ? "" : (prefixes.get(id) ?? id);

interface DetailProps {
  id: string;
  // row carries the tree's plan rollup so the progress line matches the tree
  // without a recompute (TUI reuses SelectedProgress the same way).
  row: TreeRow | undefined;
  // clock bumps on the redraw tick so relative timestamps re-render.
  clock: number;
  // version is the applied data_version; it changes on every forest reload, so
  // keying the fetch on it refetches the selected thing when its own fields
  // changed under a held selection (e.g. a CLI edit), not only when the
  // selection moves.
  version: number;
  // onChanged is invoked after a status write so the parent reloads now, letting
  // the optimistic status reconcile with the server value without waiting out the poll.
  onChanged: () => void;
  // onNavigate jumps selection to an edge neighbor, revealing it in the tree.
  onNavigate: (id: string) => void;
  // outOfScope is the filter-relaxed notice to show above the body (App.navigateTo).
  outOfScope: string | null;
}

// Detail is the right pane: a title-first view atop the composed detail from
// GET /api/things/{id}. Section order is web-specific: title + id, state line +
// status control, body, outcome + acceptance, edges grouped by relation,
// comments, inherited context. This diverges from the TUI (internal/tui/detail.go,
// which leads with the outcome and places inherited before edges) by design —
// here the title leads and the body precedes the outcome.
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
      {/* The out-of-scope notice lives here, at the Detail root, rather than
          inside DetailBody: DetailBody remounts on every selection change (the
          resource refetches), so a live region nested in it would be torn down
          and recreated together with its text — which screen readers routinely
          miss. Kept here it persists across navigation, present-and-empty until
          a notice arrives, so inserting the text fires the role=status
          announcement. The empty container stays in the a11y tree and collapses
          to zero height; styling applies via :not(:empty) (Detail.module.css). */}
      <div class={styles.outOfScope} role="status">
        {props.outOfScope}
      </div>
      <Show when={props.id} fallback={<div class={styles.empty}>(no selection)</div>}>
        <Show when={thing()} fallback={<div class={styles.empty}>loading…</div>}>
          {(t) => (
            <DetailBody
              thing={t()}
              row={props.row}
              clock={props.clock}
              onChanged={props.onChanged}
              onNavigate={props.onNavigate}
            />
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
  onNavigate: (id: string) => void;
}) {
  const t = () => props.thing;
  const priority = () => t().priority;
  const area = () => prop(t(), "area");

  // Adaptive id prefixes over every ref id shown in this pane — edge neighbors
  // (both directions) and inherited-context sources. The main thing's own id
  // renders in full (header) and stays out of the set.
  const prefixes = createMemo(() => {
    const ids: string[] = [];
    const edges = t().edges;
    for (const byType of [edges?.outgoing, edges?.incoming]) {
      for (const refs of Object.values(byType ?? {})) {
        for (const r of refs) if (r.id) ids.push(r.id);
      }
    }
    for (const e of t().inherited_context ?? []) if (e.id) ids.push(e.id);
    return shortestPrefixes(ids);
  });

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
    // Priority is NOT NULL DEFAULT 0, so it always renders (TUI shows it
    // unconditionally too) as a sign-colored direction arrow.
    parts.push({ label: "priority", value: priorityGlyph(priority()), cls: priorityToken(priority()) });
    if (area()) parts.push({ label: "area", value: area() });
    if (props.row?.hasChildren) {
      parts.push({ label: "progress", value: progressRollup(props.row.doneDesc, props.row.totalDesc) });
    }
    return parts;
  });

  return (
    <div class={styles.body}>
      <header class={styles.header}>
        <div class={styles.titleRow}>
          {/* The dot gives the pane an at-a-glance state identity in the status
              hue, echoing the colored status text in the state line below. */}
          <span class={styles.statusDot} style={{ color: `var(--status-${t().status})` }} />
          <h1 class={styles.title}>{t().title}</h1>
        </div>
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
      </section>

      <section class={styles.section}>
        <div class={styles.sectionTitle}>Body</div>
        <Show when={t().body?.trim()} fallback={<div class={styles.dim}>(no body)</div>}>
          <Markdown text={t().body!} />
        </Show>
      </section>

      <Show when={t().outcome?.trim() || t().conditions?.trim()}>
        <section class={styles.section}>
          <Show when={t().outcome?.trim()}>
            <div class={styles.sectionTitle}>Outcome</div>
            <div class={styles.outcome}>
              <Markdown text={t().outcome!} class={styles.outcomeMarkdown} />
            </div>
          </Show>
          <Show when={t().conditions?.trim()}>
            <div class={styles.subTitle}>Acceptance</div>
            <pre class={styles.text}>{t().conditions}</pre>
          </Show>
        </section>
      </Show>

      <Edges thing={t()} prefixes={prefixes()} onNavigate={props.onNavigate} />

      <Comments thing={t()} clock={props.clock} />

      <Inherited thing={t()} prefixes={prefixes()} clock={props.clock} />
    </div>
  );
}

// EdgeMap names the generated edges shape so the grouping code reads cleanly.
// NonNullable peels the optional edges container; the byType maps are keyed by
// edge type (child_of, blocks, …) to arrays of refs.
type EdgeMap = NonNullable<NonNullable<Thing["edges"]>["outgoing"]>;
type EdgeRef = EdgeMap[string][number];
type EdgeGroup = { arrow: string; type: string; refs: EdgeRef[] };

function Edges(props: {
  thing: Thing;
  prefixes: Map<string, string>;
  onNavigate: (id: string) => void;
}) {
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
            <div class={styles.edgeGroup}>
              <div class={styles.edgeRelation}>
                {g.arrow} {g.type}
              </div>
              <For each={g.refs}>
                {(r) => (
                  <button
                    type="button"
                    class={styles.edge}
                    disabled={!r.id}
                    onClick={() => props.onNavigate(r.id!)}
                    aria-label={`Go to ${r.title || shortId(props.prefixes, r.id) || "neighbor"}`}
                  >
                    <span class={styles.edgeTitle}>{r.title}</span>{" "}
                    <span class={styles.id}>{shortId(props.prefixes, r.id)}</span>
                  </button>
                )}
              </For>
            </div>
          )}
        </For>
      </section>
    </Show>
  );
}

// byline joins author / session / time into one dim line, mirroring the TUI's
// bylineParts (commentByline variant): empty author shows "unknown", session and
// time drop out when absent, time renders relative through formatTime. clock is
// the redraw tick; the reactive dependency is registered at the call site, where
// byline(props.clock, …) reads props.clock inside the tracked JSX scope, so the
// relative time re-renders when the tick advances. Taking clock as a required
// param makes dropping that read a type error rather than a silent comma-operator
// loss. `void clock` only satisfies noUnusedParameters — the param itself carries
// no tracking inside this plain function.
function byline(
  clock: number,
  author: string | undefined,
  session: string | undefined,
  createdAt: string | undefined,
) {
  void clock;
  const parts: string[] = [author?.trim() || "unknown"];
  if (session?.trim()) parts.push(`session ${session}`);
  if (createdAt?.trim()) parts.push(formatTime(createdAt));
  return parts.join(" · ");
}

// Comments is the narration thread homed on the selected thing — author /
// session / time byline over each rendered comment body.
function Comments(props: { thing: Thing; clock: number }) {
  const comments = () => props.thing.comments ?? [];
  return (
    <section class={styles.section}>
      <div class={styles.sectionTitle}>Comments ({comments().length})</div>
      <Show when={comments().length > 0} fallback={<div class={styles.dim}>(no comments yet)</div>}>
        <For each={comments()}>
          {(c) => (
            <div class={styles.feedItem}>
              <div class={styles.byline}>{byline(props.clock, c.created_by, c.session, c.created_at)}</div>
              <Show when={c.body?.trim()}>
                <Markdown text={c.body!} />
              </Show>
            </div>
          )}
        </For>
      </Show>
    </section>
  );
}

// inheritedLabel names an inherited entry's source: an ancestor plan body reads
// "from <title>", an ancestor comment "comment on <title>" — or just "comment"
// when the entry carries no title (the composed view leaves a comment's title
// empty), so the line never trails an orphaned "on".
function inheritedLabel(kind: string | undefined, title: string | undefined) {
  const t = title?.trim();
  if (kind === "comment") return t ? `comment on ${t}` : "comment";
  return t ? `from ${t}` : "from";
}

// Inherited shows the context a leaf inherits: ancestor plan bodies and comments
// pinned to ancestors, each labeled with its source thing's title and id.
function Inherited(props: { thing: Thing; prefixes: Map<string, string>; clock: number }) {
  const items = () => props.thing.inherited_context ?? [];
  return (
    <Show when={items().length > 0}>
      <section class={styles.section}>
        <div class={styles.sectionTitle}>Inherited context</div>
        <For each={items()}>
          {(e) => (
            <div class={styles.feedItem}>
              <div class={styles.byline}>
                {inheritedLabel(e.kind, e.title)}{" "}
                <span class={styles.id}>{shortId(props.prefixes, e.id)}</span>
                <Show when={e.kind === "comment"}>
                  {" — "}
                  {byline(props.clock, e.created_by, e.session, e.created_at)}
                </Show>
              </div>
              <Show when={e.body?.trim()}>
                <Markdown text={e.body!} />
              </Show>
            </div>
          )}
        </For>
      </section>
    </Show>
  );
}
