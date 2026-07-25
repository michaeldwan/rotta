import { createResource, createSignal, Show, For, createMemo, onCleanup } from "solid-js";
import type { Thing } from "../types.gen";
import type { TreeRow } from "../forest";
import { fetchThing } from "../api";
import { progressRollup, priorityGlyph, priorityToken, effective } from "../forest";
import { formatTime } from "../time";
import { StatusControl } from "./StatusControl";
import { Markdown } from "./Markdown";
import { shortestPrefixes } from "../shortid";
import { canonicalThingPath } from "../route";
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
  // onNavigate jumps selection to an edge neighbor — the canonical /thing/<id>
  // entry resolves its scope and routes there (App.navigateTo).
  onNavigate: (id: string) => void;
}

// Detail is the right pane: a document view atop the composed detail from
// GET /api/things/{id}. The section order is title + high-level meta/freshness,
// outcome, verification, body, edges, comments, inherited context, then
// provenance last.
// This diverges from the TUI (internal/tui/detail.go) by design: the web app is
// optimized for reading and reviewing a thing as a document.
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
        {/* Gate the error BEFORE reading thing(): reading an errored resource
            re-throws, which the root ErrorBoundary would catch and tear down the
            whole shell. A deleted/stale id shows an inline error instead — the
            same guard ThingRedirect uses (when={!resolved.error}). */}
        <Show when={!thing.error} fallback={<div class={styles.error}>{String(thing.error)}</div>}>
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
  const tags = () => t().tags ?? [];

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
  const freshness = createMemo(() => {
    void props.clock;
    const parts: string[] = [];
    if (t().created_at) parts.push(`created  ${formatTime(t().created_at)}`);
    if (t().updated_at) parts.push(`updated  ${formatTime(t().updated_at)}`);
    return parts.join("  ·  ");
  });

  const provenanceRows = createMemo(() => {
    const rows: { key: string; value: unknown }[] = [];
    const thing = t();
    const properties = thing.properties ?? {};
    const provenanceColumns: [string, string | undefined][] = [
      ["created by", thing.created_by],
      ["created session", thing.created_session],
      ["updated by", thing.updated_by],
      ["updated session", thing.updated_session],
    ];
    for (const [key, value] of provenanceColumns) {
      if (value?.trim()) rows.push({ key, value });
    }
    for (const key of Object.keys(properties).sort()) {
      rows.push({ key, value: properties[key] });
    }
    return rows;
  });

  const stateParts = createMemo(() => {
    const parts: { label: string; value: string; cls?: string }[] = [];
    parts.push({ label: "type", value: t().type });
    // One state word, the derived frontier (effective()) — the same value the tree
    // row and the title dot show. Raw status is dropped: it's always `open`
    // until a thing is terminal (when frontier mirrors it), so a separate `status`
    // part carried no information and read as noise beside every live thing.
    const state = effective(t());
    parts.push({ label: "status", value: state, cls: `status-${state}` });
    // Priority is NOT NULL DEFAULT 0, so it always renders (TUI shows it
    // unconditionally too) as a sign-colored direction arrow.
    parts.push({ label: "priority", value: priorityGlyph(priority()), cls: priorityToken(priority()) });
    if (tags().length) parts.push({ label: "tags", value: tags().join(", ") });
    if (props.row?.hasChildren) {
      parts.push({ label: "progress", value: progressRollup(props.row.doneDesc, props.row.totalDesc) });
    }
    return parts;
  });

  return (
    <div class={styles.body}>
      <header class={styles.header}>
        <div class={styles.titleRow}>
          {/* The dot gives the pane an at-a-glance state identity in the derived
              (effective) hue — ready green, blocked red, reviewable yellow —
              echoing the colored state word in the meta line below and the tree
              row. Reading raw status here painted it grey on every live thing. */}
          <span class={styles.statusDot} style={{ color: `var(--status-${effective(t())})` }} />
          <h1 class={styles.title}>{t().title}</h1>
        </div>
        <HeaderMeta id={t().id} signals={detailSignals(t())} />
        <div class={styles.metaLine}>
          <For each={stateParts()}>
            {(p, i) => (
              <>
                {i() > 0 && <span class={styles.sep}>·</span>}
                <span class={styles.metaPart}>
                  {p.label}:{" "}
                  <span style={p.cls ? { color: `var(--${p.cls})` } : undefined}>{p.value}</span>
                </span>
              </>
            )}
          </For>
        </div>
        <Show when={freshness()}>
          <div class={styles.freshnessLine}>{freshness()}</div>
        </Show>
        <Show when={t().id} keyed>
          {(id) => <StatusControl id={id} current={t().status} onChanged={props.onChanged} />}
        </Show>
      </header>

      <FrontierReasons thing={t()} prefixes={prefixes()} onNavigate={props.onNavigate} />

      <Show when={(t().goals?.length ?? 0) > 0}>
        <Goals thing={t()} />
      </Show>

      <section class={styles.section}>
        <div class={styles.sectionTitle}>Body</div>
        <Show when={t().body?.trim()} fallback={<div class={styles.dim}>(no body)</div>}>
          <Markdown text={t().body!} />
        </Show>
      </section>

      <Edges thing={t()} prefixes={prefixes()} onNavigate={props.onNavigate} />

      <Comments thing={t()} clock={props.clock} />

      <Inherited thing={t()} prefixes={prefixes()} clock={props.clock} />

      <Show when={provenanceRows().length > 0}>
        <footer class={styles.provenance}>
          <div class={styles.sectionTitle}>Provenance</div>
          <table class={styles.provenanceTable}>
            <tbody>
              <For each={provenanceRows()}>
                {(row) => (
                  <tr class={styles.provenanceRow}>
                    <th scope="row">{row.key}</th>
                    <td>{typeof row.value === "string" ? row.value : JSON.stringify(row.value)}</td>
                  </tr>
                )}
              </For>
            </tbody>
          </table>
        </footer>
      </Show>
    </div>
  );
}

// HeaderMeta renders the thing's id, copy controls, and optional signals below the
// title. A primary copy click copies the raw id; an ⌥- or ⌘-click copies the
// /thing/<id> link instead (ctrl is left out: on macOS a ctrl-click is a secondary
// click and never fires this handler). The button label flips to a confirmation for
// ~1.2s, announced via an aria-live region.
function HeaderMeta(props: { id: string; signals: DetailSignal[] }) {
  const [copied, setCopied] = createSignal<"id" | "link" | null>(null);
  let timer: ReturnType<typeof setTimeout> | undefined;
  onCleanup(() => clearTimeout(timer));

  async function copy(e: MouseEvent) {
    const asLink = e.altKey || e.metaKey;
    const text = asLink ? `${location.origin}${canonicalThingPath(props.id)}` : props.id;
    try {
      await navigator.clipboard.writeText(text);
      setCopied(asLink ? "link" : "id");
      clearTimeout(timer);
      timer = setTimeout(() => setCopied(null), 1200);
    } catch {
      // Clipboard write can reject (denied permission, insecure context); leave
      // the id visible and skip the confirmation rather than surfacing an error.
    }
  }

  const feedback = () =>
    copied() === "id" ? "copied" : copied() === "link" ? "link copied" : "";

  return (
    <div class={styles.idRow}>
      <span class={styles.headerId}>{props.id}</span>
      <button
        type="button"
        class={styles.copyId}
        onClick={copy}
        aria-label="Copy id to clipboard"
        title="Copy id · ⌥/⌘-click for link"
      >
        copy
      </button>
      <span class={styles.copyFeedback} role="status" aria-live="polite">
        {feedback()}
      </span>
      <For each={props.signals}>
        {(signal) => (
          <span
            class={`${styles.signalBadge} ${signal === "claimed" ? styles.claimedBadge : styles.staleBadge}`}
            title={
              signal === "claimed" ? "a session holds a live claim on this thing" : "not updated in over 14 days"
            }
          >
            {signal}
          </span>
        )}
      </For>
    </div>
  );
}

export type DetailSignal = "claimed" | "stale";

// detailSignals orders the optional thing signals in the compact metadata row
// beside the id and copy controls, rather than mixing them into workflow status.
export function detailSignals(thing: Pick<Thing, "claimed" | "stale">): DetailSignal[] {
  const signals: DetailSignal[] = [];
  if (thing.claimed) signals.push("claimed");
  if (thing.stale) signals.push("stale");
  return signals;
}

// goalStateMarker is the leading glyph for a goal's derived review state,
// read-only here (no stamping UI): "○" declared (not yet reviewed), "◐"
// approved (reviewed, not yet built), "✓" achieved (verified done). An
// unrecognized state (forward-compat) falls back to "?" rather than guessing.
// Mirrors internal/tui/detail.go goalStateMarker so the CLI/TUI/web checklist
// reads the same across surfaces.
export function goalStateMarker(state: string): string {
  switch (state) {
    case "declared":
      return "○";
    case "approved":
      return "◐";
    case "achieved":
      return "✓";
    default:
      return "?";
  }
}

// goalStateToken maps a goal's derived review state to the CSS custom property
// that colors its badge. These are the dedicated --goal-* tokens (tokens.css),
// a distinct axis from the workflow --status-* colors: a goal's
// declared/approved/achieved is not a thing's status, so the badge never
// references a --status-* token for a different meaning even though the hues
// line up. An unrecognized state falls back to the dim neutral.
export function goalStateToken(state: string): string {
  switch (state) {
    case "declared":
      return "goal-declared";
    case "approved":
      return "goal-approved";
    case "achieved":
      return "goal-achieved";
    default:
      return "fg-dim";
  }
}

type GoalEntry = NonNullable<Thing["goals"]>[number];

// Goals renders a thing's goals as a read-only checklist: one row per goal
// with a state badge, the outcome as the headline, the verification below it,
// and a stale marker when the goal text or committed work moved past what its
// latest stamp bound (goal.is_stale).
// Goals arrive pre-ordered by position (GetGoals ORDER BY position, id).
function Goals(props: { thing: Thing }) {
  const goals = () => props.thing.goals ?? [];
  return (
    <section class={styles.section}>
      <div class={styles.sectionTitle}>Goals</div>
      <For each={goals()}>{(g: GoalEntry) => <GoalRow goal={g} />}</For>
    </section>
  );
}

function GoalRow(props: { goal: GoalEntry }) {
  const g = () => props.goal;
  return (
    <div class={styles.goal}>
      <div class={styles.goalHeadline}>
        <span
          class={styles.goalMarker}
          style={{ color: `var(--${goalStateToken(g().state)})` }}
          aria-hidden="true"
        >
          {goalStateMarker(g().state)}
        </span>
        <Markdown text={g().outcome} class={styles.goalOutcome} />
        <span
          class={styles.goalStateBadge}
          style={{ color: `var(--${goalStateToken(g().state)})` }}
        >
          {g().state}
        </span>
        <Show when={g().is_stale}>
          <span class={styles.goalStale} title="goal or committed work changed since its latest stamp">
            stale
          </span>
        </Show>
      </div>
      <Show when={g().verification?.trim()}>
        <Markdown text={g().verification} class={styles.goalVerification} />
      </Show>
      <GoalStamp goal={g()} />
    </div>
  );
}

// GoalStamp shows a goal's stamp provenance — who recorded the latest verdict and
// when, plus the verdict word and any note — so "who approved this and when" is
// answerable without opening the CLI. It renders on the goal's own --goal-* color
// axis (goalStateToken), never a --status-* token. Nothing shows for an unstamped
// goal (a bare `declared` goal never reviewed): stamped_at is the tell.
function GoalStamp(props: { goal: GoalEntry }) {
  const g = () => props.goal;
  const meta = createMemo(() => {
    const parts: string[] = [];
    if (g().stamp_actor?.trim()) parts.push(g().stamp_actor!);
    if (g().stamp_session?.trim()) parts.push(g().stamp_session!);
    if (g().stamped_at?.trim()) parts.push(formatTime(g().stamped_at!));
    return parts.join(" · ");
  });
  return (
    <Show when={g().stamped_at?.trim() || g().verdict?.trim()}>
      <div class={styles.goalStamp}>
        <Show when={g().verdict?.trim()}>
          <span class={styles.goalVerdict} style={{ color: `var(--${goalStateToken(g().state)})` }}>
            {g().verdict}
          </span>
        </Show>
        <Show when={meta()}>
          <span class={styles.goalStampMeta}>{meta()}</span>
        </Show>
        <Show when={g().note?.trim()}>
          <Markdown text={g().note!} class={styles.goalStampNote} />
        </Show>
      </div>
    </Show>
  );
}

type FrontierReason = NonNullable<Thing["frontier_reasons"]>[number];

// nameForReasons builds an id → display-name lookup for the ids a thing's
// frontier_reasons point at. A reason's thing_id is the row responsible, and it
// can be any of four things, so four sources feed the map and the component
// never branches on the reason type:
//
//   - an open blocker or child — an edge neighbor, from thing.edges;
//   - a goal (a goal reason carries the goal id) — from thing.goals;
//   - the thing itself (no_goals) — its own title;
//   - a child_of ancestor (ancestor_unapproved) — from inherited_context,
//     which carries every ancestor, not just the direct parent, so an ancestor
//     several hops up still resolves to a title instead of a bare id.
//
// An open_descendant reason usually names a direct child_of child, so it
// resolves as an edge neighbor — except when the observation hangs further
// down, under any row at any depth, which no source here carries. That row
// falls back to a bare id, the same as any unresolvable ref.
export function nameForReasons(thing: Thing): Map<string, string> {
  const byId = new Map<string, string>();
  if (thing.id && thing.title) byId.set(thing.id, thing.title);
  for (const a of thing.inherited_context ?? []) {
    if (!a.kind && a.id && a.title) byId.set(a.id, a.title);
  }
  const edges = thing.edges;
  for (const byType of [edges?.outgoing, edges?.incoming]) {
    for (const refs of Object.values(byType ?? {})) {
      for (const r of refs) if (r.id && r.title) byId.set(r.id, r.title);
    }
  }
  for (const g of thing.goals ?? []) if (g.id && g.outcome) byId.set(g.id, g.outcome);
  return byId;
}

// FrontierReasons renders a thing's frontier_reasons — what the derived value
// is standing on — so a reviewer never has to open a blocker to learn what's
// holding this open. Usually that is what blocks it; on a reviewable plan it is
// the open observations waiting for review, which block nothing. The heading
// stays neutral for that reason — "Blocked by" would have been a lie on the
// reviewable case, and the type labels take the thing's own frontier color so a
// reviewable plan's agenda doesn't read blocked-red.
// It is built like Edges: iterate the reasons, use the raw `type`
// string as the label, no hardcoded enum, so a vocabulary change (a reason type
// added or removed) flows through as data with no edit here. Each reason names
// the responsible row by title with a click-through (onNavigate resolves its
// scope); a reason pointing at one of this thing's goals or at this thing
// itself renders as plain text instead. The reasons are pre-sorted server-side
// (sortFrontierReasons).
function FrontierReasons(props: {
  thing: Thing;
  prefixes: Map<string, string>;
  onNavigate: (id: string) => void;
}) {
  const reasons = () => props.thing.frontier_reasons ?? [];
  const names = createMemo(() => nameForReasons(props.thing));
  // The responsible row's name (an edge neighbor's title, or a goal reason's
  // outcome), or "" when it can't be resolved — then only the id shows, exactly
  // as Edges renders a ref with an empty title.
  const nameOf = (r: FrontierReason) => names().get(r.thing_id) ?? "";
  // A reason that doesn't point at another row renders as plain text, not a
  // click-through that goes nowhere: one of this thing's own goals
  // (goal_unapproved carries the goal id, not a thing id, and the goal is
  // already shown in the Goals section below), or this thing itself (no_goals
  // says the row you are looking at is what needs editing). Detected
  // structurally — id ∈ our goals, or id === our id — not by matching the type
  // string, so it stays vocabulary-agnostic.
  const notAnotherRow = createMemo(
    () => new Set([props.thing.id, ...(props.thing.goals ?? []).map((g) => g.id)]),
  );
  return (
    <Show when={reasons().length > 0}>
      <section class={styles.section}>
        <div class={styles.sectionTitle}>Frontier reasons</div>
        <For each={reasons()}>
          {(r) => (
            <div class={styles.reasonRow}>
              <span
                class={styles.reasonType}
                style={{ color: `var(--status-${effective(props.thing)})` }}
              >
                {r.type}
              </span>
              <Show
                when={!notAnotherRow().has(r.thing_id)}
                fallback={
                  <span class={styles.reasonTarget}>
                    <span class={styles.edgeTitle}>{nameOf(r)}</span>{" "}
                    <span class={styles.refId}>{shortId(props.prefixes, r.thing_id)}</span>
                  </span>
                }
              >
                <button
                  type="button"
                  class={styles.edge}
                  onClick={() => props.onNavigate(r.thing_id)}
                  aria-label={`Go to ${nameOf(r) || shortId(props.prefixes, r.thing_id)}`}
                >
                  <span class={styles.edgeTitle}>{nameOf(r)}</span>{" "}
                  <span class={styles.refId}>{shortId(props.prefixes, r.thing_id)}</span>
                </button>
              </Show>
            </div>
          )}
        </For>
      </section>
    </Show>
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
                    <span class={styles.refId}>{shortId(props.prefixes, r.id)}</span>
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

// transitionOrnament is the "{from} → {to}" status-change badge shown above a
// lifecycle comment's byline. The "{from} →" prefix is omitted for a
// terminal-on-create transition, where from_status is empty. Mirrors the TUI's
// transitionOrnament (internal/tui/detail.go).
function transitionOrnament(c: NonNullable<Thing["comments"]>[number]) {
  const to = c.to_status ?? "";
  return c.from_status?.trim() ? `${c.from_status} → ${to}` : to;
}

// Comments is the narration thread homed on the selected thing, one chronological
// stream. A plain note (to_status empty) renders as a full byline + body block; a
// lifecycle comment (to_status non-empty) renders the same full note plus a
// prominent {from} → {to} ornament above the byline surfacing the status change.
function Comments(props: { thing: Thing; clock: number }) {
  const comments = () => props.thing.comments ?? [];
  return (
    <section class={styles.section}>
      <div class={styles.sectionTitle}>Comments ({comments().length})</div>
      <Show when={comments().length > 0} fallback={<div class={styles.dim}>(no comments yet)</div>}>
        <For each={comments()}>
          {(c) => (
            <div class={styles.feedItem}>
              <Show when={c.to_status?.trim()}>
                <div class={styles.transitionOrnament}>{transitionOrnament(c)}</div>
              </Show>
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
                <span class={styles.refId}>{shortId(props.prefixes, e.id)}</span>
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
