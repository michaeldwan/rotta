import { createResource, createSignal, createEffect, Show, For, createMemo, onCleanup, type JSX } from "solid-js";
import type { Forest, Thing } from "../types.gen";
import type { WorkRow } from "../forest";
import { fetchThing } from "../api";
import { buildRow, effective, findNode, relatedByTag } from "../forest";
import { composeState, isTerminal, terminalMark, MARKER_COLOR, type TerminalMark } from "../state";
import { formatTime } from "../time";
import { StatusControl } from "./StatusControl";
import { Graph } from "./Graph";
import { Markdown } from "./Markdown";
import { canonicalThingPath } from "../route";
import styles from "./Detail.module.css";

interface DetailProps {
  id: string;
  // row carries the focused thing's derived list row — its composed state, folded
  // over the whole child_of subtree — so a live thing's state pill says exactly
  // what its row marker says (pillState). undefined when the thing isn't in the
  // loaded forest.
  row: WorkRow | undefined;
  // forest is the loaded forest, the only client-side source for two things the
  // composed detail payload doesn't carry: the same-tag related items, and the
  // title of an ancestor's blocker (see nameForReasons).
  forest: Forest;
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
  // onNavigate jumps selection to another thing — the canonical /thing/<id>
  // entry resolves its scope and routes there (App.navigateTo).
  onNavigate: (id: string) => void;
}

// Detail is the right pane, and it is a document: a header block (meta row, id,
// title), the slot the focused graph will fill, the goals, then the body — in
// that order, because the goals are what you review against and the body is
// supporting prose. Beside it sits a 280px rail: properties, the comment thread,
// and related items.
//
// The pane spans both columns of App's detail grid, so DetailBody returns the
// document and the rail as siblings. Every other state (no selection, loading, a
// failed fetch) is one placeholder in the document column.
export function Detail(props: DetailProps) {
  // A primitive "id@version" key drives the fetch: it changes on a selection move
  // or a data reload, so the resource refetches the selected thing then. An empty
  // id yields a falsy source, so the resource stays unfetched (no "no selection"
  // request). The fetch reads the id back off the key.
  const [thing] = createResource(
    () => (props.id ? `${props.id}@${props.version}` : false),
    (key) => fetchThing(key.slice(0, key.lastIndexOf("@"))),
  );

  // stableRow/stableForest hold the row and forest that were current the last
  // time thing() settled, not whatever the parent holds right now. A version
  // bump (a poll, or onChanged after a status write) advances props.row and
  // props.forest immediately, but re-keys the fetch above, and createResource
  // reports `refreshing` while it does: thing() keeps returning the previous
  // document until the round-trip completes. Handing DetailBody the parent's
  // live row/forest in that window composes the pill, the frontier reasons and
  // the graph from a newer snapshot than the title, goals and body sitting next
  // to them — the same "two versions of the same thing" failure the ownRow
  // mismatch guard below exists to stop for a selection move, reached here by a
  // held selection instead. Freezing until thing.loading clears keeps every
  // derived view reading the snapshot the currently-displayed document itself
  // came from.
  const [stableRow, setStableRow] = createSignal(props.row);
  const [stableForest, setStableForest] = createSignal(props.forest);
  createEffect(() => {
    if (thing.loading) return;
    setStableRow(props.row);
    setStableForest(props.forest);
  });

  return (
    <Show when={props.id} fallback={<div class={styles.placeholder}>(no selection)</div>}>
      {/* Gate the error BEFORE reading thing(): reading an errored resource
          re-throws, which the root ErrorBoundary would catch and tear down the
          whole shell. A deleted/stale id shows an inline error instead — the
          same guard ThingRedirect uses (when={!resolved.error}). */}
      <Show
        when={!thing.error}
        fallback={<div class={`${styles.placeholder} ${styles.error}`}>{String(thing.error)}</div>}
      >
        <Show when={thing()} fallback={<div class={styles.placeholder}>loading…</div>}>
          {(t) => (
            <DetailBody
              thing={t()}
              row={stableRow()}
              forest={stableForest()}
              clock={props.clock}
              onChanged={props.onChanged}
              onNavigate={props.onNavigate}
            />
          )}
        </Show>
      </Show>
    </Show>
  );
}

function DetailBody(props: {
  thing: Thing;
  row: WorkRow | undefined;
  forest: Forest;
  clock: number;
  onChanged: () => void;
  onNavigate: (id: string) => void;
}) {
  const t = () => props.thing;
  // row, but only when it is this thing's row. createResource reports `refreshing`
  // on a source change and its accessor keeps returning the previous value, so a
  // same-scope selection move P→Q renders P's document for the whole
  // /api/things/Q round-trip while the shell's row is already Q's. Handing that
  // row to pillState would paint Q's word, colour and claim dot over P's title,
  // goals and body — the one thing the pill must never do (state.ts).
  //
  // On a mismatch, derive the displayed thing's own row from the forest instead of
  // handing pillState undefined. undefined makes it compose over a childless node,
  // which is right only for a thing genuinely absent from the loaded forest (its
  // subtree isn't loaded either). During the refetch window the displayed thing IS
  // in the forest and so is its subtree, and composing over an empty child list
  // would reduce the pill to the thing's own `frontier` — `blocked` for a plan
  // holding open children, the exact value composeState exists to override. Same
  // derivation the shell uses for selectedRow (App.tsx).
  const ownRow = () => {
    if (props.row?.thing.id === props.thing.id) return props.row;
    const node = findNode(props.forest, props.thing.id);
    return node ? buildRow(node) : undefined;
  };
  return (
    <>
      <div class={styles.main}>
        <div class={styles.head}>
          <MetaRow thing={t()} row={ownRow()} />
          <h1 class={styles.title}>{t().title}</h1>
          <FrontierReasons thing={t()} forest={props.forest} onNavigate={props.onNavigate} />
          <Graph forest={props.forest} id={t().id} onNavigate={props.onNavigate} />
        </div>
        <div class={styles.doc}>
          <Goals thing={t()} clock={props.clock} />
          <Body thing={t()} />
        </div>
      </div>
      <aside class={styles.rail} aria-label="properties, thread, edges and related">
        <Properties thing={t()} clock={props.clock} onChanged={props.onChanged} />
        <Thread thing={t()} clock={props.clock} />
        <Edges thing={t()} onNavigate={props.onNavigate} />
        <Related thing={t()} forest={props.forest} onNavigate={props.onNavigate} />
      </aside>
    </>
  );
}

// PillState is what the state pill renders: one word, the colour that word is
// painted in, and whether an agent holds a claim (which adds the pulsing dot).
export interface PillState {
  word: string;
  // color is a CSS custom property name; the caller renders it as var(<color>).
  color: string;
  claimed: boolean;
}

// pillState is the pane's presented state. It consumes the list's classifier
// (state.ts) rather than deriving anything of its own, so for a live thing the
// pill and the row marker can never disagree: normally through the row the shell
// already derived, and by composing over a childless node for a thing that has no
// row (it isn't in the loaded forest, so its subtree isn't either).
//
// A terminal thing shows its own word instead, quietly — done and canceled are
// both behind you, and a closed thing reading `ready` would be worse than one
// reading `done`. Two cases sit behind that: a closed thing whose subtree is also
// inert, where composeState would answer `blocked` by elimination, and the rare
// closed thing that still holds a live descendant (nothing forbids linking a new
// child under a closed plan — see segmentsOf in forest.ts), where composeState
// would answer for the descendant rather than for the thing you opened. How a
// terminal thing presents everywhere is yek40xx1bcxha44r's question, not this
// pane's.
//
// A live note shows its own word too, the same quiet way, rather than falling
// through composeState to `blocked`. A note's frontier is `open`, which matches
// none of reviewable/ready/claimed, so composeState would answer `blocked` by the
// same elimination a terminal thing hits — and that word is false for a note: a
// note is not work, so it cannot be blocked by anything. This is the graph's own
// rule (graph/model.ts appearanceOf) and the reason WorkList's NoteRow carries no
// state marker at all.
export function pillState(thing: Thing, row: WorkRow | undefined): PillState {
  if (isTerminal(thing)) return { word: effective(thing), color: "--fg-dim", claimed: false };
  if (thing.type === "note") return { word: effective(thing), color: "--fg-dim", claimed: false };
  const state = row?.state ?? composeState({ thing, children: [] });
  return { word: state.marker, color: MARKER_COLOR[state.marker], claimed: state.claimed };
}

// MetaRow is the header block's first line: type square, type word, subtype chip,
// state pill, then — pushed right — the full id with its copy button and the two
// controls that write the thing itself. Editing the title and body has no write
// path yet, so Edit and the overflow menu render hatched and inert.
function MetaRow(props: { thing: Thing; row: WorkRow | undefined }) {
  const state = createMemo(() => pillState(props.thing, props.row));
  const copier = createCopier();
  return (
    <div class={styles.metaRow}>
      <span class={styles.typeSquare} aria-hidden="true" />
      <span class={styles.typeWord}>{props.thing.type}</span>
      <Show when={props.thing.subtype}>{(subtype) => <span class={styles.chip}>{subtype()}</span>}</Show>
      <span class={styles.statePill} style={{ "--pill-color": `var(${state().color})` }}>
        <Show when={state().claimed}>
          <span
            class={`${styles.pillDot} live-dot`}
            role="img"
            aria-label="an agent holds a claim in here"
            title="an agent holds a claim in here"
          />
        </Show>
        {state().word}
      </span>
      <span class={styles.spacer} />
      <span class={styles.idGroup}>
        <span class={styles.headerId}>{props.thing.id}</span>
        <button
          type="button"
          class={styles.glyphButton}
          onClick={() => copier.copy(props.thing.id, "copied")}
          aria-label="Copy id to clipboard"
          title="copy id"
        >
          ⧉
        </button>
      </span>
      <span class={styles.copyFeedback} role="status" aria-live="polite">
        {copier.copied()}
      </span>
      <button
        type="button"
        class={`${styles.headButton} not-wired`}
        disabled
        aria-label="Edit — not wired up yet"
        title="editing the title and body isn't wired up yet"
      >
        Edit
      </button>
      <button
        type="button"
        class={`${styles.headButton} ${styles.headButtonGlyph} not-wired`}
        disabled
        aria-label="More actions — not wired up yet"
        title="the overflow menu isn't wired up yet"
      >
        ⋯
      </button>
    </div>
  );
}

// createCopier is the copy-to-clipboard behaviour shared by the header's id
// button and the rail's id/link buttons: write the text, then show a
// confirmation word for ~1.2s in an aria-live region.
function createCopier() {
  const [copied, setCopied] = createSignal("");
  let timer: ReturnType<typeof setTimeout> | undefined;
  onCleanup(() => clearTimeout(timer));

  async function copy(text: string, confirmation: string) {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(confirmation);
      clearTimeout(timer);
      timer = setTimeout(() => setCopied(""), 1200);
    } catch {
      // Clipboard write can reject (denied permission, insecure context); leave
      // the id visible and skip the confirmation rather than surfacing an error.
    }
  }

  return { copied, copy };
}

// SectionHeading is the label-plus-rule that opens each document section: a mono
// tracked label, a hairline filling the row, and an optional trailing control.
function SectionHeading(props: { label: string; children?: JSX.Element }) {
  return (
    <div class={styles.sectionHeading}>
      <span class={styles.sectionLabel}>{props.label}</span>
      <span class={styles.rule} />
      {props.children}
    </div>
  );
}

// goalStateToken maps a goal's derived review state to the CSS custom property
// that colors its state word and its left rail. These are the dedicated --goal-*
// tokens (tokens.css), a distinct axis from the workflow --status-* colors: a
// goal's declared/approved/achieved is not a thing's status, so it never
// references a --status-* token for a different meaning even though the hues line
// up. An unrecognized state falls back to the dim neutral.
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

// GOAL_STATE_ORDER is the order the goals heading names the states in: how far
// review has got, furthest first.
const GOAL_STATE_ORDER = ["achieved", "approved", "declared"];

// goalStateSummary captions the goals section by counting states — "1 achieved ·
// 1 declared", naming only the states that have members, and appending any
// unrecognized state verbatim rather than dropping it. Same shape as the list's
// progress summary (forest.ts summarize). The design's own caption reads "1 OF 2
// APPROVED"; counting states directly says the same thing without claiming that
// an achieved goal is also an approved one.
export function goalStateSummary(goals: GoalEntry[]): string {
  const counts = new Map<string, number>();
  for (const g of goals) counts.set(g.state, (counts.get(g.state) ?? 0) + 1);
  const known = GOAL_STATE_ORDER.filter((state) => counts.has(state));
  const unknown = [...counts.keys()].filter((state) => !GOAL_STATE_ORDER.includes(state)).sort();
  return [...known, ...unknown].map((state) => `${counts.get(state)} ${state}`).join(" · ");
}

// Goals renders a thing's goals as the document's first section: the outcome is
// the headline, in serif, never a label. State is the whole answer — a goal
// edited past what its latest stamp bound already reads declared, so there is no
// separate stale marker. Goals arrive pre-ordered by position (GetGoals ORDER BY
// position, id).
function Goals(props: { thing: Thing; clock: number }) {
  const goals = () => props.thing.goals ?? [];
  return (
    <Show when={goals().length > 0}>
      <section class={styles.section}>
        <SectionHeading label={`goals · ${goalStateSummary(goals())}`} />
        <For each={goals()}>{(g) => <GoalRow goal={g} clock={props.clock} />}</For>
      </section>
    </Show>
  );
}

// stampMeta is a goal's stamp provenance in one line — "md · 22m ago" — so "who
// recorded this verdict and when" is answerable without opening the CLI. It leads
// with the verdict word when the verdict and the derived state differ, which is
// where the state alone hides something real: an `unmet` stamp reads approved,
// and a `rejected` one reads declared. An unstamped goal (never reviewed) has no
// stamped_at, and the caller says so instead.
export function stampMeta(clock: number, goal: GoalEntry): string {
  void clock;
  const parts: string[] = [];
  if (goal.verdict?.trim() && goal.verdict !== goal.state) parts.push(goal.verdict);
  if (goal.stamp_actor?.trim()) parts.push(goal.stamp_actor);
  if (goal.stamped_at?.trim()) parts.push(formatTime(goal.stamped_at));
  return parts.join(" · ");
}

function GoalRow(props: { goal: GoalEntry; clock: number }) {
  const g = () => props.goal;
  return (
    <div class={styles.goal} style={{ "--goal-color": `var(--${goalStateToken(g().state)})` }}>
      <div class={styles.goalStateLine}>
        <span class={styles.goalState}>{g().state}</span>
        <span class={styles.goalStamp} title={g().stamp_session ? `session ${g().stamp_session}` : undefined}>
          <Show when={g().stamped_at?.trim()} fallback="never reviewed">
            {stampMeta(props.clock, g())}
          </Show>
        </span>
        <span class={styles.spacer} />
        {/* Approve, reject, achieve and reset live here rather than as inline
            buttons, and none of them has a write path yet. */}
        <button
          type="button"
          class={`${styles.goalMenu} not-wired`}
          disabled
          aria-label="Goal actions — not wired up yet"
          title="the goal action menu isn't wired up yet"
        >
          ⋯
        </button>
      </div>
      <Markdown text={g().outcome} class={styles.goalOutcome} />
      <div class={styles.goalGrid}>
        <Show when={g().verification?.trim()}>
          <span class={styles.gridLabel}>verify</span>
          <Markdown text={g().verification} class={styles.goalVerification} />
        </Show>
        <Show when={g().description?.trim()}>
          <span class={styles.gridLabel}>note</span>
          <Markdown text={g().description!} class={styles.goalNote} />
        </Show>
      </div>
    </div>
  );
}

// Body is the supporting prose, below the goals. Rendered markdown at a reading
// measure; the edit affordance has no write path yet.
function Body(props: { thing: Thing }) {
  return (
    <section class={styles.section}>
      <SectionHeading label="body">
        <button
          type="button"
          class={`${styles.headingButton} not-wired`}
          disabled
          aria-label="Edit the body — not wired up yet"
          title="editing the body isn't wired up yet"
        >
          edit
        </button>
      </SectionHeading>
      <Show when={props.thing.body?.trim()} fallback={<div class={styles.dim}>(no body)</div>}>
        <Markdown text={props.thing.body} class={styles.bodyProse} />
      </Show>
    </section>
  );
}

// --- the rail ---

// RailBlock is one of the rail's three blocks: a tracked mono label, then its rows.
function RailBlock(props: { label: string; class?: string; children: JSX.Element }) {
  return (
    <div class={props.class}>
      <div class={styles.railLabel}>{props.label}</div>
      {props.children}
    </div>
  );
}

// PropRow is one properties row: a dim label, its value right-aligned, a hairline
// under it.
function PropRow(props: { label: string; align?: "start"; children: JSX.Element }) {
  return (
    <div classList={{ [styles.propRow]: true, [styles.propRowStart]: props.align === "start" }}>
      <span class={styles.propLabel}>{props.label}</span>
      {props.children}
    </div>
  );
}

// Properties is the rail's first block. Two rows are live: the id (with its two
// copy buttons) and the status select, which keeps writing through the existing
// StatusControl path. The priority stepper and the tag editor have no write path
// yet, so they render hatched around the real values — the values themselves are
// never invented.
function Properties(props: { thing: Thing; clock: number; onChanged: () => void }) {
  const t = () => props.thing;
  const copier = createCopier();
  // Re-read on the redraw clock so the relative created/updated labels advance.
  const created = createMemo(() => actorTime(props.clock, t().created_at, t().created_by));
  const updated = createMemo(() => actorTime(props.clock, t().updated_at, t().updated_by));
  return (
    <RailBlock label="properties">
      <PropRow label="id">
        <span class={styles.propValue}>
          <span class={styles.railId} title={t().id}>
            {t().id}
          </span>
          <button
            type="button"
            class={styles.glyphButton}
            onClick={() => copier.copy(t().id, "copied")}
            aria-label="Copy id to clipboard"
            title="copy id"
          >
            ⧉
          </button>
          <button
            type="button"
            class={styles.textButton}
            onClick={() => copier.copy(`${location.origin}${canonicalThingPath(t().id)}`, "link copied")}
            aria-label="Copy a link to this thing"
            title="copy link"
          >
            link
          </button>
        </span>
      </PropRow>
      <div class={styles.copyFeedback} role="status" aria-live="polite">
        {copier.copied()}
      </div>
      <PropRow label="priority">
        <span
          class={`${styles.stepper} not-wired`}
          title="the priority stepper isn't wired up yet"
          aria-label={`priority ${t().priority} — the stepper isn't wired up yet`}
        >
          <span class={styles.stepperButton} aria-hidden="true">
            −
          </span>
          <span class={styles.stepperValue}>{signed(t().priority)}</span>
          <span class={styles.stepperButton} aria-hidden="true">
            +
          </span>
        </span>
      </PropRow>
      <div class={styles.propRow}>
        <Show when={t().id} keyed>
          {(id) => <StatusControl id={id} current={t().status} onChanged={props.onChanged} />}
        </Show>
      </div>
      <PropRow label="tags" align="start">
        <span class={styles.tags}>
          <For each={t().tags ?? []}>{(tag) => <span class={styles.tag}>{tag}</span>}</For>
          <span
            class={`${styles.tagAdd} not-wired`}
            title="adding a tag isn't wired up yet"
            aria-label="adding a tag isn't wired up yet"
          >
            +
          </span>
        </span>
      </PropRow>
      <PropRow label="created">
        <span class={styles.propMono}>{created()}</span>
      </PropRow>
      <PropRow label="updated">
        <span class={styles.propMono}>
          {updated()}
          <Show when={t().stale}>
            <span class={styles.staleFlag} title="not updated in over 14 days">
              {" · stale"}
            </span>
          </Show>
        </span>
      </PropRow>
    </RailBlock>
  );
}

// signed renders a priority the way the stepper shows it: +1 / 0 / -1, so a
// positive value reads as a deliberate bump rather than a bare 1.
export function signed(value: number): string {
  return value > 0 ? `+${value}` : String(value);
}

// actorTime is a created/updated value: the timestamp, then who did it. clock is
// the redraw tick, read at the call site so the relative label advances.
function actorTime(clock: number, iso: string, actor: string | undefined): string {
  void clock;
  const when = formatTime(iso);
  return actor?.trim() ? `${when} · ${actor}` : when;
}

// initials are the two-character avatar label for a comment's author. Every
// avatar is the same neutral tint: the payload carries an author string, not
// whether that author is a person or an agent, and tinting on a guess about the
// name would be inventing a distinction the data doesn't make.
export function initials(author: string | undefined): string {
  const trimmed = author?.trim() ?? "";
  return trimmed ? trimmed.slice(0, 2).toLowerCase() : "··";
}

// transitionOrnament is the "{from} → {to}" status-change badge on a lifecycle
// comment. The "{from} →" prefix is omitted for a terminal-on-create transition,
// where from_status is empty.
export function transitionOrnament(comment: NonNullable<Thing["comments"]>[number]): string {
  const to = comment.to_status ?? "";
  return comment.from_status?.trim() ? `${comment.from_status} → ${to}` : to;
}

// Thread is the rail's comment stream, oldest to newest as the server returns it:
// an avatar, the author, the relative time, and the body. A lifecycle comment adds
// the transition badge, coloured by the status it moved to. The composer has no
// write path yet, so it renders hatched with the key that would open it.
function Thread(props: { thing: Thing; clock: number }) {
  const comments = () => props.thing.comments ?? [];
  return (
    <RailBlock label={`thread · ${comments().length}`}>
      <Show when={comments().length > 0} fallback={<div class={styles.dim}>(no comments yet)</div>}>
        <div class={styles.commentList}>
          <For each={comments()}>
            {(c) => (
              <div>
                <div class={styles.commentHead}>
                  <span class={styles.avatar} aria-hidden="true">
                    {initials(c.created_by)}
                  </span>
                  <span class={styles.commentAuthor} title={c.session ? `session ${c.session}` : undefined}>
                    {c.created_by?.trim() || "unknown"}
                  </span>
                  <span class={styles.commentTime}>{relative(props.clock, c.created_at)}</span>
                </div>
                <Show when={c.to_status?.trim()}>
                  {(to) => (
                    <span
                      class={styles.transitionBadge}
                      style={{ "--badge-color": `var(--status-${to()})` }}
                    >
                      {transitionOrnament(c)}
                    </span>
                  )}
                </Show>
                <Show when={c.body?.trim()}>
                  <Markdown text={c.body!} class={styles.commentBody} />
                </Show>
              </div>
            )}
          </For>
        </div>
      </Show>
      {/* The handoff draws a `c` keycap here. Left off for the same reason as the
          header's `n`: there is no write path yet, so no handler handles the key, and
          a keycap for a key that does nothing is an invented value. */}
      <div
        class={`${styles.composer} not-wired`}
        title="the comment composer isn't wired up yet"
        aria-label="the comment composer isn't wired up yet"
      >
        <span class={styles.composerPlaceholder}>Comment…</span>
      </div>
    </RailBlock>
  );
}

// relative formats a timestamp relatively, reading the redraw tick at the call
// site so the label advances without a reload.
function relative(clock: number, iso: string | undefined): string {
  void clock;
  return iso ? formatTime(iso) : "";
}

// EdgeMap names the generated edges shape so the grouping code below reads
// cleanly. NonNullable peels the optional edges container; the byType maps are
// keyed by edge type (child_of, blocks, relates_to, …) to arrays of refs.
type EdgeMap = NonNullable<NonNullable<Thing["edges"]>["outgoing"]>;
type EdgeRef = EdgeMap[string][number];

// DEPENDENCY_EDGE_TYPES are the two edge types the graph already draws —
// containment (child_of) and blocks. Everything else on a thing's edges falls
// through to this rail block instead: relates_to, supersedes, duplicate_of, and
// any future type nobody has drawn a home for.
const DEPENDENCY_EDGE_TYPES = new Set(["child_of", "blocks"]);

// otherEdgeGroups flattens every non-dependency edge into one row per ref —
// direction, type, and the ref itself — sorted by direction (outgoing before
// incoming), then type, then id, so the order is stable across renders. A flat
// list rather than main's per-type sub-headings, matching the same-tag related
// list's own shape.
function otherEdgeGroups(thing: Thing): { arrow: string; type: string; ref: EdgeRef }[] {
  const out: { arrow: string; type: string; ref: EdgeRef }[] = [];
  const collect = (arrow: string, byType: EdgeMap | undefined) => {
    for (const type of Object.keys(byType ?? {}).sort()) {
      if (DEPENDENCY_EDGE_TYPES.has(type)) continue;
      const refs = [...(byType?.[type] ?? [])].sort((a, b) => a.id.localeCompare(b.id));
      for (const ref of refs) out.push({ arrow, type, ref });
    }
  };
  collect("→", thing.edges?.outgoing);
  collect("←", thing.edges?.incoming);
  return out;
}

// edgeKind is one edge item's label line, the same shape as relatedKind: the
// direction and type, then — when the target is closed — its terminal mark, so
// a done target reads as done without being clicked.
export function edgeKind(arrow: string, type: string, mark: TerminalMark | null): string {
  const parts = [`${arrow} ${type}`];
  if (mark) parts.push(`${mark.glyph} ${mark.word}`);
  return parts.join(" · ");
}

// Edges is the rail's block for relates_to, supersedes and duplicate_of — the
// edge types neither the graph (child_of, blocks only) nor the same-tag related
// list reads. It sits beside Related rather than inside it: Related's own goal
// (56q354wk9pxbw7r8) verified it lists only things sharing a tag, so these
// edges get their own block instead of being folded in. A closed target renders
// dimmed with its terminal mark and stays clickable, the same as a related item
// — reusing the related item markup and CSS rather than restoring main's
// generic per-type Edges component wholesale.
function Edges(props: { thing: Thing; onNavigate: (id: string) => void }) {
  const groups = createMemo(() => otherEdgeGroups(props.thing));
  return (
    <RailBlock label="edges">
      <div class={styles.relatedList}>
        <Show when={groups().length > 0} fallback={<div class={styles.dim}>(no other edges)</div>}>
          <For each={groups()}>
            {(g) => {
              const mark = terminalMark(g.ref.status);
              return (
                <button
                  type="button"
                  classList={{ [styles.relatedItem]: true, [styles.relatedTerminal]: mark != null }}
                  onClick={() => props.onNavigate(g.ref.id)}
                >
                  <span class={styles.relatedKind}>{edgeKind(g.arrow, g.type, mark)}</span>
                  <span class={styles.relatedTitle}>{g.ref.title}</span>
                </button>
              );
            }}
          </For>
        </Show>
      </div>
    </RailBlock>
  );
}

// relatedKind is a related item's label line: what kind of thing it is, why it is
// beside this one, and — when it is closed — its terminal mark, so a done neighbour
// reads as done without being clicked. A closed neighbour is left in the block and
// dimmed rather than dropped: the list is the one surface that shows live work only,
// and a finished plan beside this one is often the context you want.
export function relatedKind(type: string, mark: TerminalMark | null): string {
  const parts = [type, "same tag"];
  if (mark) parts.push(`${mark.glyph} ${mark.word}`);
  return parts.join(" · ");
}

// Related is the rail's adjacency block — things beside this one, not
// dependencies (those are the graph's, one section up). Same-tag is derived from
// the loaded forest: anything sharing a tag with this thing, in the forest's own
// ranked order. Mentioned-in has no backing at all — nothing indexes the prose —
// so it renders hatched.
function Related(props: { thing: Thing; forest: Forest; onNavigate: (id: string) => void }) {
  const sameTag = createMemo(() => relatedByTag(props.forest, props.thing));
  return (
    <RailBlock label="related" class={styles.relatedBlock}>
      <div class={styles.relatedList}>
        <Show when={sameTag().length > 0} fallback={<div class={styles.dim}>(nothing shares a tag)</div>}>
          <For each={sameTag()}>
            {(r) => {
              const mark = terminalMark(effective(r));
              return (
                <button
                  type="button"
                  classList={{ [styles.relatedItem]: true, [styles.relatedTerminal]: mark != null }}
                  onClick={() => props.onNavigate(r.id)}
                >
                  <span class={styles.relatedKind}>{relatedKind(r.type, mark)}</span>
                  <span class={styles.relatedTitle}>{r.title}</span>
                </button>
              );
            }}
          </For>
        </Show>
        <div
          class={`${styles.relatedItem} not-wired`}
          title="mentioned-in isn't wired up yet — nothing indexes prose for references"
        >
          <span class={styles.relatedKind}>mentioned in</span>
          <span class={styles.relatedTitle}>not wired up yet</span>
        </div>
      </div>
    </RailBlock>
  );
}

type FrontierReason = NonNullable<Thing["frontier_reasons"]>[number];

// nameForReasons builds an id → display-name lookup for the ids a thing's
// frontier_reasons point at. A reason's thing_id is the row responsible, and it
// can be any of five things, so five sources feed the map and the component never
// branches on the reason type:
//
//   - an open blocker or child — an edge neighbor, from thing.edges;
//   - a goal (a goal reason carries the goal id) — from thing.goals;
//   - the thing itself (no_goals) — its own title;
//   - a child_of ancestor (ancestor_unapproved) — from inherited_context,
//     which carries every ancestor, not just the direct parent;
//   - a blocker OF an ancestor (ancestor_blocker) — from the loaded forest.
//
// That last source is the fix for 6vv7ny42r0d1wwj4: an ancestor_blocker's
// thing_id is neither an edge neighbor of this thing nor an ancestor of it, so
// none of the composed payload's own collections carry its title and the row
// rendered as a bare id. The forest does carry it, since it is a thing in the
// project like any other. Two ids still fall back to the bare id, both because
// the forest is the current scope's: a blocker in another scope, and (as before) an
// open_descendant hanging below a direct child.
export function nameForReasons(thing: Thing, forest: Forest = []): Map<string, string> {
  const byId = new Map<string, string>();
  const fromForest = (nodes: Forest) => {
    for (const n of nodes) {
      if (n.thing.id && n.thing.title) byId.set(n.thing.id, n.thing.title);
      fromForest(n.children ?? []);
    }
  };
  fromForest(forest);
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

// FrontierReasons says what the thing's state is standing on — usually what
// blocks it, and on a reviewable plan the open notes waiting for review. It sits
// in the header block, directly under the title, because it is what explains the
// state pill above it.
//
// It is built as data: the raw `type` string is the label and there is no
// hardcoded enum, so a vocabulary change flows through with no edit here. Each
// reason names the responsible row by title with a click-through (onNavigate
// resolves its scope); a reason pointing at one of this thing's goals or at this
// thing itself renders as plain text instead. The reasons are pre-sorted
// server-side (sortFrontierReasons).
function FrontierReasons(props: { thing: Thing; forest: Forest; onNavigate: (id: string) => void }) {
  const reasons = () => props.thing.frontier_reasons ?? [];
  const names = createMemo(() => nameForReasons(props.thing, props.forest));
  // The responsible row's name, or its bare id when nothing carries a title for it.
  const nameOf = (r: FrontierReason) => names().get(r.thing_id) ?? r.thing_id;
  // A reason that doesn't point at another row renders as plain text, not a
  // click-through that goes nowhere: one of this thing's own goals
  // (goal_unapproved carries the goal id, not a thing id, and the goal is already
  // shown in the goals section below), or this thing itself (no_goals says the row
  // you are looking at is what needs editing). Detected structurally — id ∈ our
  // goals, or id === our id — not by matching the type string, so it stays
  // vocabulary-agnostic.
  const notAnotherRow = createMemo(
    () => new Set([props.thing.id, ...(props.thing.goals ?? []).map((g) => g.id)]),
  );
  return (
    <Show when={reasons().length > 0}>
      <div class={styles.reasons}>
        <For each={reasons()}>
          {(r) => (
            <div class={styles.reasonRow}>
              <span class={styles.reasonType}>{r.type}</span>
              <Show
                when={!notAnotherRow().has(r.thing_id)}
                fallback={
                  <span class={styles.reasonName} title={nameOf(r)}>
                    {nameOf(r)}
                  </span>
                }
              >
                <button
                  type="button"
                  class={styles.reasonLink}
                  onClick={() => props.onNavigate(r.thing_id)}
                  aria-label={`Go to ${nameOf(r)}`}
                  title={nameOf(r)}
                >
                  {nameOf(r)}
                </button>
              </Show>
            </div>
          )}
        </For>
      </div>
    </Show>
  );
}
