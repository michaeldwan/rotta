import type { Thing, TreeNode } from "./types.gen";

// Presented state — the one place the dashboard turns a thing's canonical
// signals into the word a person scanning the list reads. The list's row markers
// and the detail pane's state pill both come from here, so the two can never
// disagree.
//
// Canonical state and presented state are separate concerns. `frontier` answers
// an agent's question — can I operate on this row in a loop — and for a plan
// holding open children the answer is `blocked`, correctly, because no agent can
// act on the plan itself. A person is asking something else: is anything in here
// waiting on me, is there work available to pick up, are agents on it, or is
// nothing in here pickable. So the marker is composed over the row AND its whole
// child_of subtree. Nothing here is faked: every signal (`frontier`, `claimed`,
// `stale`) already arrives on each forest node, set together by
// attachFrontierBulk in internal/db/frontier.go.
//
// The vocabulary is the model's own — `reviewable`, `ready`, `claimed`,
// `blocked` — so the dashboard and the CLI teach one set of words.

// TERMINAL_GLYPH is the glyph a closed thing carries, keyed by the terminal statuses
// (db.TerminalStatuses()). One table, because the list is the only surface that drops
// terminal things — everywhere else you already have a subject (the graph's nodes,
// the parent chip above it, the rail's related items) a done thing has to look the
// same. It is also the only place those two words are written down here.
export const TERMINAL_GLYPH = { done: "✓", canceled: "✕" } as const;

// The same table keyed by an arbitrary string, which is what a status or a frontier
// is. Derived rather than restated, so adding a terminal status is one edit.
const GLYPH_BY_WORD = new Map<string, string>(Object.entries(TERMINAL_GLYPH));

// A thing reads terminal by its raw status or by its derived frontier.
export function isTerminal(thing: Thing): boolean {
  return GLYPH_BY_WORD.has(thing.status) || GLYPH_BY_WORD.has(thing.frontier ?? "");
}

// TerminalMark pairs the glyph with the model's own word for the state, so whatever
// draws it can name it rather than leaving the glyph to be guessed at.
export interface TerminalMark {
  glyph: string;
  word: string;
}

// terminalMark is the mark for a status word, or null when the word is not a
// terminal one. Callers pass the word their surface would show anyway: a thing's
// derived status, or an EdgeRef's bare `status`, which is all a ref carries.
export function terminalMark(word: string): TerminalMark | null {
  const glyph = GLYPH_BY_WORD.get(word);
  return glyph ? { glyph, word } : null;
}

// StateMarker is the composed word a row shows. Four values, one word each, all
// of them the model's own. Changing what a marker is *called* is changing a
// string in the component; the derivation below is what decides which one wins.
export type StateMarker = "reviewable" | "ready" | "claimed" | "blocked";

// MARKER_COLOR names the CSS custom property each marker paints with. Amber is
// the only "come here" colour and stays rare; green means no obstacle; blue
// means an agent is on it; blocked gets no hue at all. There is no red here: whether
// an obstruction sits inside or outside a plan is investigation work, and it
// belongs on the surfaces built for investigating.
//
// blocked is --fg-dim, not --state-queued. The design's own accessibility floor
// (docs/design/dashboard-2026-07/README.md) puts --fg-dim (#a09a8e) at the dimmest
// colour allowed for text and reserves --state-queued (#6f6a5f) for dots, rules and
// bars — a marker is a 10px label, so the quieter token would fail AA at ~3.2:1.
export const MARKER_COLOR: Record<StateMarker, string> = {
  reviewable: "--state-attention",
  ready: "--state-ready",
  claimed: "--state-working",
  blocked: "--fg-dim",
};

// ComposedState is what a row renders: the marker that won, plus whether an
// agent holds a claim anywhere in the subtree.
export interface ComposedState {
  marker: StateMarker;
  // claimed rides alongside the marker rather than replacing it — `claimed` is
  // not a Frontier member (internal/db/frontier.go: it rides alongside whatever
  // frontier a thing reads), and the pulsing dot treats it the same way. It is
  // composed over the subtree exactly like the marker, so a plan with a claimed
  // child shows the dot even though the plan itself carries no claim.
  claimed: boolean;
}

// composeState folds a node and its whole child_of subtree into the state the
// row presents. First match wins:
//
//  1. reviewable — anything in the subtree is `reviewable`: something in here
//     needs you and only you.
//  2. ready — anything in the subtree is `ready` and NOT claimed: there is work
//     in here to pick up. This is the case the composition exists for — a plan
//     is `blocked` on `open_child` while a child of it is `ready`, and the
//     useful thing to say is that there is work available.
//  3. claimed — anything in the subtree is claimed and rule 2 did not fire:
//     agents are on it and there is nothing else here to pick up.
//  4. blocked — everything else.
//
// The property this produces: `ready` shows exactly when `things ready` on that
// row would hand something back. That is what rule 2's not-claimed clause is
// for — ready.go excludes claimed things from `things ready` (`AND NOT EXISTS
// (SELECT 1 FROM claims_live ...)`), so dropping the clause would make the
// marker promise work the CLI refuses to give. A claimed leaf therefore reads
// `claimed`, not `ready`.
//
// Terminal things contribute nothing: closed work is neither waiting on you nor
// pickable. A leaf collapses to its own state, since its subtree is itself.
export function composeState(node: TreeNode): ComposedState {
  let reviewable = false;
  let ready = false;
  let claimed = false;

  const walk = (n: TreeNode) => {
    const t = n.thing;
    if (!isTerminal(t)) {
      if (t.frontier === "reviewable") reviewable = true;
      if (t.frontier === "ready" && !t.claimed) ready = true;
      if (t.claimed) claimed = true;
    }
    for (const c of n.children ?? []) walk(c);
  };
  walk(node);

  const marker: StateMarker = reviewable ? "reviewable" : ready ? "ready" : claimed ? "claimed" : "blocked";
  return { marker, claimed };
}
