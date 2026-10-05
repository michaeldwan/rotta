import {
  createResource,
  createSignal,
  createEffect,
  Show,
  For,
  createMemo,
  onCleanup,
  type JSX,
} from "solid-js";
import type { Actor, EdgeGroups, EdgeType, Forest, Thing } from "../types";
import type { WorkRow } from "../forest";
import { fetchThing } from "../api";
import { buildRow, effective, findNode, relatedByTag } from "../forest";
import { composeState, isTerminal, terminalMark, MARKER_COLOR, type TerminalMark } from "../state";
import { formatAge, formatTime } from "../time";
import { StatusControl } from "./StatusControl";
import { Graph } from "./Graph";
import { Markdown } from "./Markdown";
import { thingPath, type ProjectRef } from "../route";
import { actorInitials, trimActor, actorText, byAgent } from "../actor";
import { ActorName } from "./ActorName";
import styles from "./Detail.module.css";

interface DetailProps {
  project: ProjectRef;
  // id is the focused thing, undefined for no selection.
  id: number | undefined;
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
  // onChanged is invoked after a status write so the parent checks for it now,
  // letting the optimistic status reconcile with the server value without
  // waiting for the next poll or push.
  onChanged: () => void;
  // onNavigate jumps selection to another thing in the project (App.navigateTo).
  onNavigate: (id: number) => void;
}

// Detail is the right pane, and it is a document: a header block (meta row, id,
// title), then the document itself — the graph, the goals, then the body — in that
// order, because the goals are what you review against and the body is supporting
// prose. Beside it sits a 280px rail: properties, the comment thread, and related
// items.
//
// Only the header block holds still. The graph scrolls with the goals and the body
// because it is part of the document, not a pane of its own: it is as tall as the
// plan it draws, and pinning it above the scroll gave the pane a third fixed region
// that grew until it had squeezed the goals and the body out of the viewport
// entirely. A plan with eighteen children showed nothing but graph.
//
// The pane spans both columns of App's detail grid, so DetailBody returns the
// document and the rail as siblings. Every other state (no selection, loading, a
// failed fetch) is one placeholder in the document column.
export function Detail(props: DetailProps) {
  // A primitive "id@version" key drives the fetch: it changes on a selection move
  // or a data reload, so the resource refetches the selected thing then. No id
  // yields a falsy source, so the resource stays unfetched (no "no selection"
  // request). The fetch reads the id back off the key.
  const [thing] = createResource(
    () => (props.id !== undefined ? `${props.id}@${props.version}` : false),
    (key) => fetchThing(props.project, Number(key.slice(0, key.lastIndexOf("@")))),
  );

  // stableRow/stableForest hold the row and forest that were current the last
  // time thing() settled, not whatever the parent holds right now. A version
  // bump (a new data version, or onChanged after a status write) advances props.row and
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
    <Show
      when={props.id !== undefined}
      fallback={<div class={styles.placeholder}>(no selection)</div>}
    >
      {/* Gate the error BEFORE reading thing(): reading an errored resource
          re-throws, which the root ErrorBoundary would catch and tear down the
          whole shell. A deleted/stale id shows an inline error instead. */}
      <Show
        when={!thing.error}
        fallback={<div class={`${styles.placeholder} ${styles.error}`}>{String(thing.error)}</div>}
      >
        <Show when={thing()} fallback={<div class={styles.placeholder}>loading…</div>}>
          {(t) => (
            <DetailBody
              project={props.project}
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
  project: ProjectRef;
  thing: Thing;
  row: WorkRow | undefined;
  forest: Forest;
  clock: number;
  onChanged: () => void;
  onNavigate: (id: number) => void;
}) {
  const t = () => props.thing;
  // row, but only when it is this thing's row. createResource reports `refreshing`
  // on a source change and its accessor keeps returning the previous value, so a
  // selection move P→Q renders P's document for the whole
  // api/things/Q round-trip while the shell's row is already Q's. Handing that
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
          <MetaRow thing={t()} row={ownRow()} clock={props.clock} />
          <h1 class={styles.title}>{t().title}</h1>
          <FrontierReasons thing={t()} forest={props.forest} onNavigate={props.onNavigate} />
        </div>
        {/* The thread is a document section, after the body. It is prose — the
            place a decision gets written down — and it belongs with the other
            prose rather than in a 280px column, where a comment wrapped at about
            thirty characters a line and every code span broke across two of them.
            Chronologically it also comes last: the goals are what the work is
            graded against, the body is what it is, and the thread is what happened
            while it was done. */}
        <div class={styles.doc}>
          <Graph forest={props.forest} id={t().id} onNavigate={props.onNavigate} />
          <Goals thing={t()} clock={props.clock} />
          <Summary text={t().summary} />
          <Body thing={t()} />
          <Thread thing={t()} clock={props.clock} />
        </div>
      </div>
      {/* What is left in the rail is all scan-and-click: fixed-size facts, then the
          relationships, in the order you would picture them. Nothing in here is
          read a line at a time any more, which is what lets every block stand at
          its own height without one of them pushing the others out of view. */}
      <aside class={styles.rail} aria-label="properties, edges and related">
        <Properties
          project={props.project}
          thing={t()}
          clock={props.clock}
          onChanged={props.onChanged}
        />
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

type Claim = NonNullable<Thing["claim"]>;

// MetaPiece is one piece of a meta line: text, or who made a write, which the
// line renders as an ActorName.
export type MetaPiece = string | { actor: Actor };

// actorPiece is an actor's piece of a meta line, none when it has no parts set.
function actorPiece(actor: Actor | undefined): MetaPiece[] {
  return actor === undefined || trimActor(actor) === undefined ? [] : [{ actor }];
}

// metaText is a meta line as plain text: its pieces joined by " · ", an actor in
// its compact form (actorText).
export function metaText(pieces: readonly MetaPiece[]): string {
  return pieces.map((p) => (typeof p === "string" ? p : actorText(p.actor))).join(" · ");
}

// MetaLine renders a meta line's pieces joined by " · ".
function MetaLine(props: { pieces: readonly MetaPiece[] }) {
  return (
    <For each={props.pieces}>
      {(piece, i) => (
        <>
          {i() > 0 ? " · " : ""}
          {typeof piece === "string" ? piece : <ActorName actor={piece.actor} />}
        </>
      )}
    </For>
  );
}

// claimMeta is a live claim on the thing itself in one line: who holds it and how
// long they have held it, "md@maco claude-code · 4m". The age counts from
// claimed_at, when the claim was first taken, in the work list's units
// (formatAge). A claim with no recorded holder shows its age alone. clock is the
// redraw tick, read here so the age advances without a reload.
export function claimMeta(clock: number, claim: Claim, now: Date = new Date()): MetaPiece[] {
  void clock;
  const pieces = actorPiece(claim.claimed_by);
  const ms = Date.parse(claim.claimed_at);
  if (!Number.isNaN(ms)) pieces.push(formatAge(ms, now));
  return pieces;
}

// claimTitle is claimMeta's tooltip: when the claim was taken and when it expires
// unless its holder makes another call carrying its token.
export function claimTitle(clock: number, claim: Claim): string {
  void clock;
  return `claimed ${formatTime(claim.claimed_at)} · expires ${formatTime(claim.expires_at)}`;
}

// MetaRow is the header block's first line: type square, type word, subtype chip,
// state pill, the holder and age of a claim on this thing, then — pushed right —
// the full id with its copy button and the two controls that write the thing
// itself. Editing the title and body has no write path yet, so Edit and the
// overflow menu render hatched and inert.
//
// The holder is read from the thing's own claim, not the pill's: the pill's dot is
// composed over the subtree, so a plan shows it for a claimed child, and that
// child's holder is not this plan's.
function MetaRow(props: { thing: Thing; row: WorkRow | undefined; clock: number }) {
  const state = createMemo(() => pillState(props.thing, props.row));
  const copier = createCopier();
  return (
    <div class={styles.metaRow}>
      <span class={styles.typeSquare} aria-hidden="true" />
      <span class={styles.typeWord}>{props.thing.type}</span>
      <Show when={props.thing.subtype}>
        {(subtype) => <span class={styles.chip}>{subtype()}</span>}
      </Show>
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
      <Show when={props.thing.claim}>
        {(claim) => (
          <span class={styles.claimMeta} title={claimTitle(props.clock, claim())}>
            <MetaLine pieces={claimMeta(props.clock, claim())} />
          </span>
        )}
      </Show>
      <span class={styles.spacer} />
      <span class={styles.idGroup}>
        <span class={styles.headerId}>#{props.thing.id}</span>
        <button
          type="button"
          class={styles.glyphButton}
          onClick={() => copier.copy(String(props.thing.id), "copied")}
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
export function goalStateSummary(goals: readonly GoalEntry[]): string {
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
export function stampMeta(clock: number, goal: GoalEntry): MetaPiece[] {
  void clock;
  const pieces: MetaPiece[] = [];
  if (goal.verdict?.trim() && goal.verdict !== goal.state) pieces.push(goal.verdict);
  pieces.push(...actorPiece(goal.stamp_actor));
  if (goal.stamped_at?.trim()) pieces.push(formatTime(goal.stamped_at));
  return pieces;
}

function GoalRow(props: { goal: GoalEntry; clock: number }) {
  const g = () => props.goal;
  return (
    <div class={styles.goal} style={{ "--goal-color": `var(--${goalStateToken(g().state)})` }}>
      <div class={styles.goalStateLine}>
        <span class={styles.goalState}>{g().state}</span>
        <span class={styles.goalStamp}>
          <Show when={g().stamped_at?.trim()} fallback="never reviewed">
            <MetaLine pieces={stampMeta(props.clock, g())} />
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
      {/* Say when an outcome or verification is empty rather than leave a gap. */}
      <Show
        when={g().outcome.trim()}
        fallback={<div class={`${styles.goalOutcome} ${styles.goalMissing}`}>no outcome</div>}
      >
        <Markdown text={g().outcome} class={styles.goalOutcome} />
      </Show>
      <div class={styles.goalGrid}>
        <span class={styles.gridLabel}>verify</span>
        <Show
          when={g().verification.trim()}
          fallback={<div class={`${styles.goalVerification} ${styles.goalMissing}`}>none</div>}
        >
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

// Summary is the server's generated summary of the body and goals, placed just
// above the body so the two can be read against each other. It starts
// collapsed. The server sends one only while it is current, else null.
function Summary(props: { text: Thing["summary"] }) {
  return (
    <Show when={props.text}>
      {(text) => (
        <details class={`${styles.section} ${styles.summary}`}>
          <summary class={styles.sectionHeading}>
            <span class={styles.sectionLabel}>summary</span>
            <span class={styles.rule} />
          </summary>
          <p class={styles.summaryText}>{text()}</p>
        </details>
      )}
    </Show>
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
// StatusControl path. The tag editor has no write path yet, so it renders
// hatched and inert.
function Properties(props: {
  project: ProjectRef;
  thing: Thing;
  clock: number;
  onChanged: () => void;
}) {
  const t = () => props.thing;
  const copier = createCopier();
  // Re-read on the redraw clock so the relative created/updated labels advance.
  const created = createMemo(() => relative(props.clock, t().created_at));
  const updated = createMemo(() => relative(props.clock, t().updated_at));
  return (
    <RailBlock label="properties">
      <PropRow label="id">
        <span class={styles.propValue}>
          <span class={styles.railId}>#{t().id}</span>
          <button
            type="button"
            class={styles.glyphButton}
            onClick={() => copier.copy(String(t().id), "copied")}
            aria-label="Copy id to clipboard"
            title="copy id"
          >
            ⧉
          </button>
          <button
            type="button"
            class={styles.textButton}
            onClick={() =>
              copier.copy(`${location.origin}${thingPath(props.project, t().id)}`, "link copied")
            }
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
      <div class={styles.propRow}>
        <Show when={t().id} keyed>
          {(id) => (
            <StatusControl
              project={props.project}
              id={id}
              current={t().status}
              onChanged={props.onChanged}
            />
          )}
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
      <PropRow label="created" align="start">
        <span class={styles.propMono}>
          {created()}
          <PropActor actor={t().created_by} />
        </span>
      </PropRow>
      <PropRow label="updated" align="start">
        <span class={styles.propMono}>
          {updated()}
          <Show when={t().stale}>
            <span class={styles.staleFlag} title="not updated in over 14 days">
              {" · stale"}
            </span>
          </Show>
          <PropActor actor={t().updated_by} />
        </span>
      </PropRow>
    </RailBlock>
  );
}

// PropActor is who made a created/updated write, on its own line under the
// timestamp: the rail is too narrow for both on one line, and wrapping them
// together split the actor wherever the line ran out.
function PropActor(props: { actor: Actor | undefined }) {
  return (
    <Show when={trimActor(props.actor)}>
      <span class={styles.propActor}>
        <ActorName actor={props.actor} />
      </span>
    </Show>
  );
}

// transitionOrnament is the "{from} → {to}" status-change badge on a lifecycle
// comment. The "{from} →" prefix is omitted for a terminal-on-create transition,
// where from_status is empty.
export function transitionOrnament(comment: NonNullable<Thing["comments"]>[number]): string {
  const to = comment.to_status ?? "";
  return comment.from_status?.trim() ? `${comment.from_status} → ${to}` : to;
}

// transitionColor is the transition badge's colour: the `--status-<name>` token of
// the status it moved to, or a neutral one for a status with no token, such as
// `active` or `planned` in historical comments.
export function transitionColor(to: string): string {
  return `var(--status-${to}, var(--fg-faint))`;
}

// Thread is the rail's comment stream, oldest to newest as the server returns it:
// an avatar, the author, the relative time, and the body. The avatar is round for
// a comment a person wrote directly and square for one an agent wrote, with the
// agent's initials, since the author's agent part says which. A lifecycle comment adds
// the transition badge, coloured by the status it moved to. The composer has no
// write path yet, so it renders hatched with the key that would open it.
function Thread(props: { thing: Thing; clock: number }) {
  const comments = () => props.thing.comments ?? [];
  return (
    <section class={styles.section}>
      <SectionHeading label={`thread · ${comments().length}`} />
      <Show when={comments().length > 0} fallback={<div class={styles.dim}>(no comments yet)</div>}>
        <div class={styles.commentList}>
          <For each={comments()}>
            {(c) => (
              <div class={styles.comment}>
                <div class={styles.commentHead}>
                  <span
                    classList={{
                      [styles.avatar]: true,
                      [styles.avatarAgent]: byAgent(c.created_by),
                    }}
                    aria-hidden="true"
                  >
                    {actorInitials(c.created_by)}
                  </span>
                  <span class={styles.commentAuthor}>
                    <Show when={trimActor(c.created_by)} fallback="unknown">
                      <ActorName actor={c.created_by} />
                    </Show>
                  </span>
                  <span class={styles.commentTime}>{relative(props.clock, c.created_at)}</span>
                </div>
                <Show when={c.to_status?.trim()}>
                  {(to) => (
                    <span
                      class={styles.transitionBadge}
                      style={{ "--badge-color": transitionColor(to()) }}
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
    </section>
  );
}

// relative formats a timestamp relatively, reading the redraw tick at the call
// site so the label advances without a reload.
function relative(clock: number, iso: string | undefined): string {
  void clock;
  return iso ? formatTime(iso) : "";
}

// EdgeMap names the generated edges shape so the grouping code below reads
// cleanly: the byType maps are keyed by edge type (child_of, blocks,
// relates_to, …) to arrays of refs.
type EdgeMap = EdgeGroups;
type EdgeRef = NonNullable<EdgeMap[EdgeType]>[number];

// GRAPH_ONLY_EDGE_TYPES is what these blocks leave to the graph: `blocks`, which
// the graph draws as the upstream and downstream flanks either side of the box.
// Containment used to be left to it too, and that was the hole — it gave
// `child_of` exactly one surface, the spatial one, so a plan's finished children
// could only be reached by reading them off a picture.
const GRAPH_ONLY_EDGE_TYPES = new Set(["blocks"]);

// EDGE_GROUP_LABELS names each edge type from the focused thing's own side, per
// direction. An `→ child_of` row is genuinely ambiguous — the arrow reads as
// easily as "is a child of" as "has a child" — and the same is true of every
// asymmetric type, so none of them are drawn as arrows. `relates_to` is symmetric
// and takes one name in both directions, which merges its two directions into a
// single group.
const EDGE_GROUP_LABELS: Record<string, { outgoing: string; incoming: string }> = {
  child_of: { outgoing: "parent", incoming: "children" },
  supersedes: { outgoing: "supersedes", incoming: "superseded by" },
  duplicate_of: { outgoing: "duplicate of", incoming: "duplicated by" },
  relates_to: { outgoing: "relates to", incoming: "relates to" },
};

// GROUP_ORDER is the order the groups appear in the rail, and it is the whole
// point of grouping them: it is meant to match where you would put each relation
// if you were picturing the thing. Containment is the strong axis and comes first
// — what holds this, then what this holds. Lineage follows, oldest relation to
// newest: what this replaced, what replaced it, and the two duplicate directions.
// Loose association comes last, because it says the least about where a thing sits.
//
// A type nobody has listed here still renders, after all of these, under its own
// arrowed name — an unlisted type should show up as an unplaced group rather than
// vanish from the rail.
const GROUP_ORDER = [
  "parent",
  "children",
  "supersedes",
  "superseded by",
  "duplicate of",
  "duplicated by",
  "relates to",
];

// EdgeGroup is one rail block's worth of edges: every neighbour reached by the
// same relation, under the name of that relation.
export interface EdgeGroup {
  label: string;
  refs: readonly EdgeRef[];
}

// edgeGroups buckets a thing's direct edges by relation and orders both the
// buckets and their contents.
//
// Within a group the live neighbours come first. A plan accumulates finished
// children forever and only ever holds a few open ones, so the order the server
// happened to return would bury the one row you can act on under seventeen you
// cannot. Order within live and within closed is the server's own.
export function edgeGroups(thing: Thing): EdgeGroup[] {
  const byLabel = new Map<string, EdgeRef[]>();
  const collect = (direction: "outgoing" | "incoming", byType: EdgeMap | undefined) => {
    for (const type of Object.keys(byType ?? {}).sort() as EdgeType[]) {
      if (GRAPH_ONLY_EDGE_TYPES.has(type)) continue;
      const arrow = direction === "outgoing" ? "→" : "←";
      const label = EDGE_GROUP_LABELS[type]?.[direction] ?? `${arrow} ${type}`;
      const into = byLabel.get(label) ?? [];
      into.push(...(byType?.[type] ?? []));
      byLabel.set(label, into);
    }
  };
  collect("outgoing", thing.edges?.outgoing);
  collect("incoming", thing.edges?.incoming);

  const rank = (label: string) => {
    const i = GROUP_ORDER.indexOf(label);
    return i === -1 ? GROUP_ORDER.length : i;
  };
  return [...byLabel.entries()]
    .map(([label, refs]) => ({
      label,
      refs: [
        ...refs.filter((ref) => terminalMark(ref.status) == null),
        ...refs.filter((ref) => terminalMark(ref.status) != null),
      ],
    }))
    .sort((a, b) => rank(a.label) - rank(b.label) || a.label.localeCompare(b.label));
}

// Edges is the rail's account of a thing's direct relationships — one block per
// relation, in GROUP_ORDER. It is the dense, always-present counterpart to the
// graph: the graph is what you read to see the shape of the work, and this is what
// you read to find one specific thing and click it, which a picture scaled to fit
// is bad at.
//
// One block per relation rather than one list with the relation repeated on every
// row. The flat version is what the previous dashboard did and it was hard to
// parse — on a plan with eighteen children the words `CHILD · ✕ CANCELED` appeared
// seventeen times, so the repetition was most of the ink and told you nothing you
// could not get from the block you were already inside.
//
// These blocks are the only surface that lists a plan's closed children. The work
// list shows live things only and the graph is about to stop drawing finished
// ones, so a closed neighbour renders dimmed, carrying its terminal mark, and
// stays clickable.
function Edges(props: { thing: Thing; onNavigate: (id: number) => void }) {
  const groups = createMemo(() => edgeGroups(props.thing));
  return (
    <Show
      when={groups().length > 0}
      fallback={
        <RailBlock label="edges">
          <div class={styles.dim}>(no edges)</div>
        </RailBlock>
      }
    >
      <For each={groups()}>
        {(group) => (
          <RailBlock
            label={group.refs.length > 1 ? `${group.label} · ${group.refs.length}` : group.label}
          >
            <div class={styles.relatedList}>
              <For each={group.refs}>
                {(ref) => {
                  const mark = terminalMark(ref.status);
                  return (
                    <button
                      type="button"
                      classList={{
                        [styles.edgeItem]: true,
                        [styles.relatedTerminal]: mark != null,
                      }}
                      onClick={() => props.onNavigate(ref.id)}
                    >
                      {/* The mark holds a column of its own, empty on a live row, so
                          the titles start at one x and the closed rows read as a
                          column of marks rather than as ragged prefixes. */}
                      <span
                        class={styles.edgeMark}
                        role={mark ? "img" : undefined}
                        aria-label={mark?.word}
                        title={mark?.word}
                      >
                        {mark?.glyph ?? ""}
                      </span>
                      <span class={styles.edgeTitle}>{ref.title}</span>
                    </button>
                  );
                }}
              </For>
            </div>
          </RailBlock>
        )}
      </For>
    </Show>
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
function Related(props: { thing: Thing; forest: Forest; onNavigate: (id: number) => void }) {
  const sameTag = createMemo(() => relatedByTag(props.forest, props.thing));
  return (
    <RailBlock label="related" class={styles.relatedBlock}>
      <div class={styles.relatedList}>
        <Show
          when={sameTag().length > 0}
          fallback={<div class={styles.dim}>(nothing shares a tag)</div>}
        >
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

// GOAL_REASON is the one frontier reason whose thing_id names a goal rather than
// a thing: goal_unapproved carries the goal's number within this thing. Goal
// numbers and thing ids are both small integers, so the two can't share one
// lookup — a goal numbered 3 and thing #3 would collide.
const GOAL_REASON = "goal_unapproved";

// nameForReasons builds an id → display-name lookup for the things a thing's
// frontier_reasons point at (every reason but GOAL_REASON). A reason's thing_id
// is the row responsible, and it can be any of four things, so four sources feed
// the map:
//
//   - an open blocker or child — an edge neighbor, from thing.edges;
//   - the thing itself (no_goals) — its own title;
//   - a child_of ancestor (ancestor_unapproved) — from ancestors, which
//     carries every ancestor, not just the direct parent;
//   - a blocker OF an ancestor (ancestor_blocker), or an open_descendant below a
//     direct child — from the loaded forest.
//
// An ancestor_blocker's thing_id is neither an edge neighbor of this thing nor an
// ancestor of it, so none of the composed payload's own collections carry its
// title. The forest does, since it holds every thing in the project.
export function nameForReasons(thing: Thing, forest: Forest = []): Map<number, string> {
  const byId = new Map<number, string>();
  const fromForest = (nodes: Forest) => {
    for (const n of nodes) {
      if (n.thing.title) byId.set(n.thing.id, n.thing.title);
      fromForest(n.children ?? []);
    }
  };
  fromForest(forest);
  if (thing.title) byId.set(thing.id, thing.title);
  for (const a of thing.ancestors ?? []) {
    if (a.title) byId.set(a.id, a.title);
  }
  const edges = thing.edges;
  for (const byType of [edges?.outgoing, edges?.incoming]) {
    for (const refs of Object.values(byType ?? {})) {
      for (const r of refs) if (r.title) byId.set(r.id, r.title);
    }
  }
  return byId;
}

// FrontierReasons says what the thing's state is standing on — usually what
// blocks it, and on a reviewable plan the open notes waiting for review. It sits
// in the header block, directly under the title, because it is what explains the
// state pill above it.
//
// It is built as data: the raw `type` string is the label, so a new reason type
// flows through with no edit here; only GOAL_REASON is named, because its id is a
// goal's. Each reason names the responsible row by title with a click-through; a
// reason pointing at one of this thing's goals or at this thing itself renders as
// plain text instead. The reasons arrive sorted by the server.
function FrontierReasons(props: {
  thing: Thing;
  forest: Forest;
  onNavigate: (id: number) => void;
}) {
  const reasons = () => props.thing.frontier_reasons ?? [];
  const names = createMemo(() => nameForReasons(props.thing, props.forest));
  const goalOutcome = (n: number) => props.thing.goals?.find((g) => g.id === n)?.outcome;
  // The responsible row's name, or its bare #id (or goal number) when nothing
  // carries a title for it.
  const nameOf = (r: FrontierReason) =>
    r.type === GOAL_REASON
      ? (goalOutcome(r.thing_id) ?? `goal ${r.thing_id}`)
      : (names().get(r.thing_id) ?? `#${r.thing_id}`);
  // A reason that doesn't point at another row renders as plain text, not a
  // click-through that goes nowhere: one of this thing's own goals (already shown
  // in the goals section below), or this thing itself (no_goals says the row you
  // are looking at is what needs editing).
  const notAnotherRow = (r: FrontierReason) =>
    r.type === GOAL_REASON || r.thing_id === props.thing.id;
  return (
    <Show when={reasons().length > 0}>
      <div class={styles.reasons}>
        <For each={reasons()}>
          {(r) => (
            <div class={styles.reasonRow}>
              <span class={styles.reasonType}>{r.type}</span>
              <Show
                when={!notAnotherRow(r)}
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
