import type { Forest, Thing, TreeNode } from "../types";
import {
  composeState,
  isTerminal,
  terminalMark,
  TERMINAL_GLYPH,
  type ComposedState,
  type TerminalMark,
} from "../state";
import { effective, findNode } from "../forest";
import { layoutLane, titleHeight, titleLines, type Lane } from "./layout";

// The focused graph's model: everything the component renders, derived from the
// loaded forest and nothing else. Pure — no Solid, no DOM, no fetch. The component
// walks this and draws boxes at the coordinates layout.ts computed.
//
// It answers one question in three edges, always the same three whatever is
// focused: containment (a bordered box holding the focused thing's children in
// dependency order), upstream (`depends on`, one level, left of the box) and
// downstream (`unblocks`, one level, right of the box). The parent is a chip above
// the graph — an edge, not a container.
//
// Everything comes from /api/forest. ListRootThings and GetChildren both call
// attachEdgesBulk, so every forest node arrives with its full EdgesByDirection
// alongside its frontier, type, goals and tags. No per-child fetch, no
// new endpoint, no N+1.

// A `blocks` EdgeRef as it arrives on a forest node: id, title, status and
// updated_at/by — no type, no frontier. That is why a node's state comes from its
// own forest node, and why a neighbour the loaded forest does not hold (one in
// another project, say) draws from its status alone (refNode below).
type EdgeRef = NonNullable<NonNullable<Thing["edges"]>["incoming"]>[string][number];

// CHIP_GLYPH is the corner-chip vocabulary for a thing's state and type,
// not its goals' review states.
//
// The done and canceled glyphs are not here: they come from state.ts's
// terminalMark, shared with the parent chip and the rail's related items so a
// closed thing carries one mark on every surface.
const CHIP_GLYPH = {
  reviewable: "◐",
  outsideBlocked: "!",
  plan: "▪",
  note: "·",
} as const;

// ChipShape carries the thing's type without a hue — a plan gets a squared chip, a
// note a dashed ring, anything else a circle. Colour is left free for state, which
// is the redesign's whole colour rule.
export type ChipShape = "circle" | "square" | "dashed";

// NodeChip is the corner chip overhanging a node's top-right. It is the only place
// the graph teaches its glyph vocabulary, so `word` is what a hover names — the
// model's own word for the state, from the same classifier the list markers use
// (state.ts), never a label invented here.
export interface NodeChip {
  glyph: string;
  // pulse replaces the glyph with a pulsing dot: an agent holds a claim.
  pulse: boolean;
  shape: ChipShape;
  word: string;
}

// NodeTone is the node's state as one word the stylesheet keys on. It drives the
// node's border and tint and the chip's colour together, so a state can't end up
// with a border saying one thing and a chip saying another. The colours themselves
// live in Graph.module.css against the design's tokens.
export type NodeTone =
  | "neutral" // queued behind its own siblings — no hue at all, and most of the graph
  | "plan" // queued, but a plan: the type mark in the neutral hue
  | "ready" // pickable, nobody on it
  | "working" // an agent holds a claim
  | "attention" // only you can move it
  | "snag" // a blocker outside the plan
  | "done"
  | "canceled"
  | "note";

// MetaTone selects how the node's second meta line is painted. `snag` is the only
// coloured one — red is reserved for a real snag, and a blocker outside the plan is
// the graph's one instance of it.
export type MetaTone = "snag" | "claim";

// NodeMeta is the optional second line under a node's title. hatched marks a line
// whose value has no backing yet: `db.Thing` exposes `claimed` as a bare bool, so
// the design's `claude · 4m` cannot be rendered and the line shows as not-wired
// rather than inventing a holder and an elapsed time.
export interface NodeMeta {
  text: string;
  tone: MetaTone;
  hatched: boolean;
}

// ChildStrip is the progress strip on a node with children: up to 5 segments filled
// proportionally, with the count carrying the exact truth. Canceled descendants are
// left out of both numbers — abandoned work is not part of the plan any more, the
// same rule the list's strip follows (forest.ts segmentsOf).
export interface ChildStrip {
  // filled is one boolean per segment, at most STRIP_SEGMENTS.
  filled: boolean[];
  done: number;
  total: number;
}

// GraphNode is one box the component draws.
export interface GraphNode {
  id: number;
  title: string;
  // type is absent for a neighbour the loaded forest does not hold — an EdgeRef
  // carries no type, and guessing one would put the wrong shape on the chip.
  type?: Thing["type"];
  tone: NodeTone;
  chip: NodeChip | null;
  meta: NodeMeta | null;
  strip: ChildStrip | null;
  // titleHeight is derived from which extras this node carries (layout.ts), and
  // titleLines is the whole-line count that height holds — the title fills the one
  // and ends on a boundary of the other.
  titleHeight: number;
  titleLines: number;
  // dimmed recedes a node that is not the subject: a terminal thing, or a sibling
  // of the focused task.
  dimmed: boolean;
  // focused rings the node you are looking at, when it appears inside the box.
  focused: boolean;
  // struck strikes a canceled node's title. It stays drawn so the topology still
  // explains itself.
  struck: boolean;
}

// BoxKind is what the containment box holds.
//   own    — the focused thing's own children (label `THIS PLAN · …`).
//   parent — the containing plan, when the focused thing has no children of its
//            own: a task then sits among its dimmed siblings (`IN PLAN · …`), a
//            note alone in its home (`ATTACHED TO · …`).
//   none   — nothing contains it and it contains nothing; the graph is one node.
export type BoxKind = "own" | "parent" | "none";

// CollapsedMembers stands in for the finished members the pane leaves out. It is a
// count, not a disappearance: the row it draws is clickable and opens the expanded
// graph, which draws every one of them in their own ranks.
export interface CollapsedMembers {
  done: number;
  canceled: number;
}

// GraphBox is the containment box: its label, the thing the label links to, and the
// laid-out lane of members.
export interface GraphBox {
  kind: BoxKind;
  label: string;
  // link is the thing the label navigates to — the containing plan for a `parent`
  // box, null for the others (an `own` box labels the thing you are already on).
  link: number | null;
  members: GraphNode[];
  lane: Lane;
  // empty is a plan nobody has decomposed yet. The box still draws, with a dashed
  // placeholder, so the state is legible. It asks about the members the box really
  // has, not the ones the pane chose to draw, so a plan whose work is all behind it
  // does not read as one nobody has decomposed.
  empty: boolean;
  // collapsed is the finished members the pane left out — null in the expanded
  // graph, and on a box that had none to leave out.
  collapsed: CollapsedMembers | null;
}

// ParentChip is the containing plan, drawn above the graph as a chip rather than a
// container.
export interface ParentChip {
  id: number;
  title: string;
  // terminal is the done/canceled mark (state.ts), null for a live parent. The chip
  // is the only thing on screen that can say the container is closed before you click
  // it, and it stays clickable either way — that click is how a finished plan's
  // context is recovered.
  terminal: TerminalMark | null;
}

// GraphModel is the whole graph.
export interface GraphModel {
  // parent is the chip on its own line above the graph. Absent when the box
  // already names the parent (a `parent` box) or there is no parent.
  parent: ParentChip | null;
  upstream: GraphNode[];
  box: GraphBox;
  downstream: GraphNode[];
}

// blocksEdges reads one direction's `blocks` refs off a thing. Incoming `blocks`
// are the prerequisites (upstream); outgoing are what this thing unblocks
// (downstream).
function blocksEdges(thing: Thing, direction: "incoming" | "outgoing"): readonly EdgeRef[] {
  return thing.edges?.[direction]?.blocks ?? [];
}

// firstParent is the thing's `child_of` target — the plan or task that contains it.
// A thing can carry several `child_of` edges; the graph draws one container, so it
// takes the first the server returned.
function firstParent(thing: Thing): EdgeRef | undefined {
  return thing.edges?.outgoing?.child_of?.[0];
}

// collectSubtree adds a forest node's id and every id beneath it to `into`.
function collectSubtree(node: TreeNode, into: Set<number>): void {
  into.add(node.thing.id);
  for (const c of node.children ?? []) collectSubtree(c, into);
}

// blockedFromOutside decides whether a node carries the `blocker outside the plan`
// meta line. This is the graph's own derivation and the only place in the dashboard
// that asks *why* something is blocked — the list markers deliberately ask only
// whether anything in a subtree is actionable.
//
// Classify by reason type first. Only `open_blocker` gets a membership test, and
// getting that wrong is not a corner case: it would mark most nodes as
// outside-blocked. What each reason's ThingID points at
// (internal/db/frontier.go, internal/db/views/frontier_reasons.sql):
//
//   ancestor_blocker    — the blocker to go land, taken unconditionally with no
//                         membership test. Usually outside the plan: it gates a
//                         live `child_of` ancestor's whole subtree, and the
//                         ordinary case is a blocker that sits above or beside
//                         that subtree entirely. It is not outside the plan by
//                         construction, though: `blocks` and `child_of` are
//                         validated as separate edge types (wouldCycle in
//                         internal/db/edge.go checks only same-type
//                         reachability), so nothing stops a thing from being
//                         both a live child of this plan and a direct `blocks`
//                         predecessor of the plan itself. That thing is inside
//                         the plan, and `ancestor_blockers` (internal/db/views/)
//                         would still hand every one of its siblings an
//                         `ancestor_blocker` reason pointing at it. That
//                         reachable case is untested here; whether it should
//                         still read as an outside blocker is filed as a
//                         question, not answered by this unconditional `true`.
//   open_blocker        — a `blocks` predecessor. Outside only when it is not one
//                         of the things inside the plan. This is the one test.
//   ancestor_unapproved — the *ancestor plan*, never inside this node's own
//                         subtree. A membership test would read it as outside and
//                         mark it wrongly: a node waiting on its parent plan's
//                         goals is not snagged on anything external.
//   goal_unapproved     — a goal's number within the node, not a thing id. A
//                         membership test would compare it with thing ids it
//                         has nothing to do with.
//   no_goals            — the blocked node itself.
//   open_child /
//   unplanned_child     — the child. Routine, never an outside blocker.
//
// `inside` is the plan's membership: the box owner plus every id in the box members'
// subtrees. "Outside the plan" is exactly "not in that set", which is what the meta
// line's words claim.
export function blockedFromOutside(thing: Thing, inside: ReadonlySet<number>): boolean {
  for (const reason of thing.frontier_reasons ?? []) {
    if (reason.type === "ancestor_blocker") return true;
    if (reason.type === "open_blocker" && !inside.has(reason.thing_id)) return true;
  }
  return false;
}

// subtreeProgress counts a node's descendants and how many are done, over the whole
// child_of subtree and excluding the node itself. Canceled descendants are left out
// of both numbers.
function subtreeProgress(node: TreeNode): { done: number; total: number } {
  let done = 0;
  let total = 0;
  const walk = (n: TreeNode) => {
    for (const c of n.children ?? []) {
      const status = effective(c.thing);
      if (status !== "canceled") {
        total++;
        if (status === "done") done++;
      }
      walk(c);
    }
  };
  walk(node);
  return { done, total };
}

// STRIP_SEGMENTS caps the strip at five segments. Past five, segments fill
// proportionally and the count carries the exact truth.
const STRIP_SEGMENTS = 5;

// childStrip builds the progress strip, or null for a node with no children.
function childStrip(node: TreeNode): ChildStrip | null {
  const { done, total } = subtreeProgress(node);
  if (total === 0) return null;
  const segments = Math.min(total, STRIP_SEGMENTS);
  const fill = Math.round((done / total) * segments);
  return { filled: Array.from({ length: segments }, (_, i) => i < fill), done, total };
}

// chipShape carries the type: squared for a plan, a dashed ring for a note, a circle
// for a task or for a neighbour whose type the forest doesn't hold.
function chipShape(type: Thing["type"] | undefined): ChipShape {
  if (type === "plan") return "square";
  if (type === "note") return "dashed";
  return "circle";
}

// Appearance is a node's tone and its corner chip, resolved together so the border
// and the chip can never contradict each other.
interface Appearance {
  tone: NodeTone;
  chip: NodeChip | null;
}

// terminalAppearance is what a done or canceled thing looks like. Split out because
// a neighbour built from an EdgeRef has nothing but its status to go on. The glyph
// comes from the shared table (state.ts TERMINAL_GLYPH), which the parent chip and
// the rail's related items read too.
function terminalAppearance(word: string, shape: ChipShape): Appearance {
  const canceled = word === "canceled";
  return {
    tone: canceled ? "canceled" : "done",
    chip: {
      glyph: canceled ? TERMINAL_GLYPH.canceled : TERMINAL_GLYPH.done,
      pulse: false,
      shape,
      word,
    },
  };
}

// appearanceOf resolves a node's tone and chip. The state word comes from the
// shared classifier (state.ts), so the graph, the list markers and the detail pill
// can never disagree about what a thing's state is called.
//
// Resolution order, first match winning: terminal status, then a note (not work —
// "pickable" and "waiting on you" don't apply to it, so it shows its own status
// word), then the composed marker. A blocked node whose blocker sits outside the
// plan takes the `!` snag chip; an ordinary blocked task takes no chip at all,
// which is the design's point — waiting its turn is most of the graph and is
// working as designed, so it gets no colour and no mark.
//
// `state` is the already-composed state and `outsideBlocked` the already-resolved
// answer (see resolveOutsideBlocked): both are passed in rather than derived here, so
// this and nodeMeta cannot reach different conclusions from the same inputs.
function appearanceOf(thing: Thing, state: ComposedState, outsideBlocked: boolean): Appearance {
  const shape = chipShape(thing.type);
  const word = effective(thing);
  if (isTerminal(thing)) return terminalAppearance(word, shape);
  if (thing.type === "note") {
    return { tone: "note", chip: { glyph: CHIP_GLYPH.note, pulse: false, shape, word } };
  }
  const marker = state.marker;
  switch (marker) {
    case "reviewable":
      return {
        tone: "attention",
        chip: { glyph: CHIP_GLYPH.reviewable, pulse: false, shape, word: marker },
      };
    case "claimed":
      return { tone: "working", chip: { glyph: "", pulse: true, shape, word: marker } };
    case "ready":
      // No glyph of its own: a green ring with nothing in it reads as "no
      // obstacle", which is what ready means. A plan keeps `▪`, since the type mark
      // is what tells you the node rolls up a subtree.
      return {
        tone: "ready",
        chip: {
          glyph: thing.type === "plan" ? CHIP_GLYPH.plan : "",
          pulse: false,
          shape,
          word: marker,
        },
      };
    default:
      if (outsideBlocked) {
        return {
          tone: "snag",
          chip: { glyph: CHIP_GLYPH.outsideBlocked, pulse: false, shape, word: marker },
        };
      }
      // Queued behind its own siblings, with nothing external in the way: no chip.
      // A plan keeps its type mark, in the neutral hue.
      if (thing.type === "plan") {
        return {
          tone: "plan",
          chip: { glyph: CHIP_GLYPH.plan, pulse: false, shape, word: marker },
        };
      }
      return { tone: "neutral", chip: null };
  }
}

// nodeMeta picks the node's one second line. At most one fits — the geometry allows a
// single 17px row, and that row costs the title two of its three lines, so the line is
// for the exceptional node only: one whose obstruction sits outside the plan, or one an
// agent is holding. Everything a node routinely is — its type, its state, its age —
// is already on it without a second row, in the corner chip and the border tone.
//
// A note used to spend that row on `note · issue · 1d`. The dashed chip already says
// note, so the row said almost nothing and said it on every note in the box.
//
// It branches in the same order appearanceOf does, on the same three questions —
// terminal, then note, then the composed state — so the line and the chip are two
// views of one classification rather than two orderings that can disagree. Both of the
// early exits are load-bearing, because composeState folds a node's whole subtree and
// keeps walking children even when the node itself is closed (state.ts):
//
//   - A closed thing is behind you. A claim held somewhere under a canceled plan is
//     real (cancel preserves a descendant that another live parent also holds — see
//     PreservedBoundaryDescendants in internal/db/child_closure.go), but "claim holder"
//     under a struck-through `✕` would read as an agent working on the canceled thing.
//   - A note is not work. A `child_of` chain can run task → note → plan, so a note's
//     subtree can hold a claimed descendant; the claim is that descendant's, not the
//     note's, so neither of the two remaining lines is ever the note's to carry.
function nodeMeta(thing: Thing, state: ComposedState, outsideBlocked: boolean): NodeMeta | null {
  if (isTerminal(thing)) return null;
  if (thing.type === "note") return null;
  if (outsideBlocked) return { text: "blocker outside the plan", tone: "snag", hatched: false };
  if (state.claimed) {
    // The holder and the elapsed time have no backing: `db.Thing` exposes `claimed`
    // as a bare bool. The line renders hatched rather than inventing `claude · 4m`.
    return { text: "claim holder", tone: "claim", hatched: true };
  }
  return null;
}

// NodeOptions is what every node in one graph shares.
interface NodeOptions {
  inside: ReadonlySet<number>;
  // focusID is the thing the graph is drawn for, undefined for a node drawn alone.
  focusID: number | undefined;
  // dimSiblings recedes the box's members that are not the focused thing. It is set
  // only for a `parent` box, where the box is the containing plan and the siblings
  // are context rather than the subject.
  dimSiblings: boolean;
  // askWhyBlocked gates the `blocker outside the plan` line. It is on for the box's
  // members and off for the flanks, because "the plan" in that phrase means this box:
  // a flanking neighbour's own obstruction is a question about its graph, not this
  // one, and measuring it against this box would call a blocker sitting beside it in
  // its own plan "outside".
  askWhyBlocked: boolean;
}

// resolveOutsideBlocked is the one place the `blocker outside the plan` question gets
// its answer, so the node's chip and its meta line are two renderings of one decision
// rather than two derivations that can disagree.
//
// The composed state gates it. A node whose subtree holds pickable or claimed work
// reads `ready` or `claimed` — there is something to get on with in there, so the node
// is not what anyone is stuck on, and a red line under a green ring would say two
// things at once. That case is reachable: `blocked_flag` on a plan comes from its own
// `blocks` predecessor (internal/db/views/things_frontier.sql) and is independent of
// whether its children are individually ready, so a plan can carry an outside blocker
// in its own reasons while composing to `ready`. Red stays for the node that really is
// the obstruction.
function resolveOutsideBlocked(thing: Thing, state: ComposedState, opts: NodeOptions): boolean {
  if (!opts.askWhyBlocked) return false;
  if (state.marker !== "blocked") return false;
  return blockedFromOutside(thing, opts.inside);
}

// buildNode derives one box from a forest node.
function buildNode(node: TreeNode, opts: NodeOptions): GraphNode {
  const thing = node.thing;
  // One walk of the subtree, shared by everything below that needs the composed state.
  const state = composeState(node);
  const outsideBlocked = resolveOutsideBlocked(thing, state, opts);
  const strip = childStrip(node);
  const meta = nodeMeta(thing, state, outsideBlocked);
  const focused = thing.id === opts.focusID;
  const { tone, chip } = appearanceOf(thing, state, outsideBlocked);
  return {
    id: thing.id,
    title: thing.title,
    type: thing.type,
    tone,
    chip,
    meta,
    strip,
    titleHeight: titleHeight({ strip: strip != null, meta: meta != null }),
    titleLines: titleLines({ strip: strip != null, meta: meta != null }),
    dimmed: isTerminal(thing) || (opts.dimSiblings && !focused),
    focused,
    struck: effective(thing) === "canceled",
  };
}

// buildNodeModel derives one node on its own, outside any lane — what the graph
// would draw for this forest node if nothing else were on screen. The specimen
// sheet renders each node type and each state chip through it, so a node cannot be
// drawn one way in the graph and another on its own spec sheet.
//
// `inside` defaults to the node itself, which is the honest reading for a node with
// no plan around it: any `open_blocker` it carries is then outside.
export function buildNodeModel(
  node: TreeNode,
  inside: ReadonlySet<number> = new Set([node.thing.id]),
): GraphNode {
  return buildNode(node, {
    inside,
    focusID: undefined,
    dimSiblings: false,
    askWhyBlocked: true,
  });
}

// refNode draws a neighbour the loaded forest does not hold. An EdgeRef carries a
// title and a status and nothing else, so the node gets no type, no strip and no
// meta line — everything drawn is something the ref actually said.
function refNode(ref: EdgeRef): GraphNode {
  const terminal = ref.status === "done" || ref.status === "canceled";
  const { tone, chip } = terminal
    ? terminalAppearance(ref.status, "circle")
    : ({ tone: "neutral", chip: null } satisfies Appearance);
  return {
    id: ref.id,
    title: ref.title,
    tone,
    chip,
    meta: null,
    strip: null,
    titleHeight: titleHeight(),
    titleLines: titleLines(),
    dimmed: terminal,
    focused: false,
    struck: ref.status === "canceled",
  };
}

// boxLabel is the containment box's caption: `THIS PLAN · 4 TASKS · 1 DONE` for a
// thing's own children, `IN PLAN · <title> ↗` for a focused task's containing plan,
// `ATTACHED TO · <title> ↗` for a focused note's home.
// `terminal` is the parent's mark when the container is closed, so the label says so.
// Without it, a note filed under a finished plan reads as if the plan were still live:
// `ATTACHED TO · <title> ↗` says nothing about the container's state.
function boxLabel(
  kind: BoxKind,
  focus: Thing,
  parentTitle: string,
  members: readonly TreeNode[],
  terminal: TerminalMark | null,
): string {
  if (kind === "parent") {
    const lead = focus.type === "note" ? "ATTACHED TO" : "IN PLAN";
    // Uppercased to match the label's own literal caps (`IN PLAN`, `1 DONE`);
    // nothing in the CSS transforms this string.
    const mark = terminal ? ` · ${terminal.word.toUpperCase()}` : "";
    return `${lead} · ${parentTitle}${mark} ↗`;
  }
  const lead = `THIS ${focus.type.toUpperCase()}`;
  if (members.length === 0) return `${lead} · NO TASKS YET`;
  // "TASKS" when that is what they all are, "CHILDREN" when the box mixes types or
  // holds a plan or a note.
  const stem = members.every((m) => m.thing.type === "task") ? "TASK" : "CHILD";
  const noun = members.length === 1 ? stem : stem === "TASK" ? "TASKS" : "CHILDREN";
  const done = members.filter((m) => effective(m.thing) === "done").length;
  const counted = `${lead} · ${members.length} ${noun}`;
  return done > 0 ? `${counted} · ${done} DONE` : counted;
}

// laneEdges turns the members' `blocks` edges into the layout's edge list. Only
// edges between two members place anything (layoutLane drops the rest); an edge
// leaving the box is drawn as a flank instead.
function laneEdges(members: readonly TreeNode[]): { from: number; to: number }[] {
  return members.flatMap((m) =>
    blocksEdges(m.thing, "outgoing").map((ref) => ({ from: m.thing.id, to: ref.id })),
  );
}

// GraphScope is which of the two graphs is being built. They are different
// pictures, not one picture at two sizes:
//
//   pane — the glance. The focused thing, what comes before it, what comes after
//          it, and the children that are still live. Finished members collapse to
//          a count, because a chain of seventeen done tasks costs seventeen ranks
//          of lane (NODE_WIDTH + RANK_SEP each) and the sequence between them is
//          the part nobody needs: they are all done. That width is what scaled the
//          pane's drawing to a fifth and made every title unreadable.
//   expanded — the overlay behind `⤢ expand`. Everything, in its own ranks. The
//          overlay pans and zooms, so width costs it nothing. The word is the one
//          the component already uses for this state, in its `expanded` signal and
//          its `expandedPanel` class.
//
// Nothing is hidden either way. A collapsed member keeps its row in the detail
// rail's `children` block, and the pane's collapsed count opens this same graph at
// `expanded`.
export type GraphScope = "pane" | "expanded";

// buildGraph derives the whole graph for a focused thing, or null when the loaded
// forest does not hold it (the detail pane fetches its subject by id, so it can be
// showing a thing newer than the last forest load).
export function buildGraph(
  forest: Forest,
  focusID: number,
  scope: GraphScope = "pane",
): GraphModel | null {
  const node = findNode(forest, focusID);
  if (!node) return null;
  const focus = node.thing;
  const children = node.children ?? [];
  const parentRef = firstParent(focus);
  const parentNode = parentRef ? findNode(forest, parentRef.id) : undefined;
  // The parent's mark, for whichever way the parent is drawn (the chip above the
  // graph, or the `parent` box's label). Its state comes from the forest node when
  // the forest holds it and from the edge ref's bare status otherwise — a ref
  // carries a status and nothing else.
  const parentTerminal = terminalMark(
    parentNode ? effective(parentNode.thing) : (parentRef?.status ?? ""),
  );

  // A thing with children shows what it is made of, whatever its type — that is the
  // box's question, and hiding a task's children to draw its siblings instead would
  // answer a different one. Only a childless thing borrows its container: a task
  // then sits among its dimmed siblings, a note alone in its home.
  let kind: BoxKind;
  let members: readonly TreeNode[];
  if (children.length > 0) {
    kind = "own";
    members = children;
  } else if (focus.type === "plan") {
    // A plan nobody has decomposed yet still draws its box, so the state is legible.
    kind = "own";
    members = [];
  } else if (parentNode) {
    kind = "parent";
    // A note has no lane at all — just its home box, holding the note itself.
    members = focus.type === "note" ? [node] : (parentNode.children ?? []);
  } else {
    kind = "none";
    members = [node];
  }

  // The plan's membership, as the outside-blocker line means it: the box owner plus
  // everything in the members' subtrees. A blocker in that set is inside the plan;
  // anything else is outside. Taken over every member, not the drawn ones — a
  // finished sibling is still inside the plan whether or not the pane drew it, and
  // measuring against the drawn set would call it an outside blocker.
  const inside = new Set<number>([
    kind === "parent" && parentNode ? parentNode.thing.id : focus.id,
  ]);
  for (const m of members) collectSubtree(m, inside);

  // The pane draws the live members and collapses the rest. The focused thing is
  // always drawn, even when it is itself closed: the graph is what you are looking
  // at, and dropping its subject would leave you nowhere.
  const allMembers = members;
  let collapsed: CollapsedMembers | null = null;
  if (scope === "pane") {
    const dropped = allMembers.filter((m) => isTerminal(m.thing) && m.thing.id !== focusID);
    if (dropped.length > 0) {
      members = allMembers.filter((m) => !isTerminal(m.thing) || m.thing.id === focusID);
      collapsed = {
        done: dropped.filter((m) => effective(m.thing) === "done").length,
        canceled: dropped.filter((m) => effective(m.thing) === "canceled").length,
      };
    }
  }

  const memberOpts: NodeOptions = {
    inside,
    focusID,
    dimSiblings: kind === "parent" && focus.type !== "note",
    askWhyBlocked: true,
  };
  const lane = layoutLane(
    members.map((m) => m.thing.id),
    laneEdges(members),
  );

  const box: GraphBox = {
    kind,
    // The label counts every member, drawn or collapsed — `4 TASKS · 3 DONE` is the
    // box's own truth and does not change with which graph you are looking at.
    label:
      kind === "none"
        ? ""
        : boxLabel(
            kind,
            focus,
            parentNode?.thing.title ?? parentRef?.title ?? "",
            allMembers,
            parentTerminal,
          ),
    link: kind === "parent" && parentRef ? parentRef.id : null,
    members: members.map((m) => buildNode(m, memberOpts)),
    lane,
    empty: kind === "own" && allMembers.length === 0,
    collapsed,
  };

  // A flank is context: never dimmed for that (only for being terminal), and never
  // asked why it is blocked — see askWhyBlocked.
  const flankOpts: NodeOptions = { inside, focusID, dimSiblings: false, askWhyBlocked: false };
  const flank = (refs: readonly EdgeRef[]) =>
    refs.map((ref) => {
      const found = findNode(forest, ref.id);
      return found ? buildNode(found, flankOpts) : refNode(ref);
    });

  return {
    parent:
      kind === "own" && parentRef
        ? { id: parentRef.id, title: parentRef.title, terminal: parentTerminal }
        : null,
    upstream: flank(blocksEdges(focus, "incoming")),
    box,
    downstream: flank(blocksEdges(focus, "outgoing")),
  };
}
