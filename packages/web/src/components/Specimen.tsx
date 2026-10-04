import type { JSX } from "solid-js";
import type { EdgeType, Forest, Thing, TreeNode } from "../types";
import { buildNodeModel } from "../graph/model";
import { NODE_HEIGHT, NODE_SEP, NODE_WIDTH, RANK_SEP } from "../graph/layout";
import { Graph, GraphNodeCard } from "./Graph";
import styles from "./Specimen.module.css";
import { tid, type Draft } from "../fixtureIds";

// The graph's specimen sheet — screen F of the handoff, at /_specimen in dev. It is
// the graph's spec and its test surface in one: every node type, every state chip,
// every topology, the empty plan, the orphan, a title long enough to clip, and the
// five frontier reasons that decide whether a node is blocked from outside. It stays
// after the build rather than being deleted, because the cases it holds are the ones
// a screenshot of real data won't reliably contain.
//
// Everything here goes through the production path: hand-written forest fixtures
// into buildGraph / buildNodeModel, then the same components the detail pane
// renders. A specimen that drew its own boxes would pass while the real graph was
// broken.

const NOW = Date.now();
const ISO = (daysAgo: number) => new Date(NOW - daysAgo * 86_400_000).toISOString();

function thing(over: Partial<Thing> & { id: number; title: string }): Thing {
  return {
    body: "",
    status: "open",
    type: "task",
    frontier: "blocked",
    created_at: ISO(30),
    updated_at: ISO(1),
    ...over,
  } as Thing;
}

function node(t: Thing, children: TreeNode[] = []): TreeNode {
  return { thing: t, children };
}

// ref is the EdgeRef shape a forest node carries for its neighbours: id, title,
// status and when the edge was last written. The dashboard sends no summary.
function ref(t: Thing) {
  return { id: t.id, title: t.title, status: t.status, updated_at: t.updated_at };
}

// blocks records a `blocks` edge in both directions, the way attachEdgesBulk hands
// it over: outgoing on the prerequisite, incoming on the thing that waits.
function blocks(from: Thing, to: Thing): void {
  push(from, "outgoing", "blocks", ref(to));
  push(to, "incoming", "blocks", ref(from));
}

// contains records a `child_of` edge from child to parent. Only the outgoing side
// is written: containment reaches the model through the forest's own nesting, and
// the parent's incoming `child_of` list is something nothing here reads.
function contains(parent: Thing, child: Thing): void {
  push(child, "outgoing", "child_of", ref(parent));
}

function push(
  t: Thing,
  direction: "incoming" | "outgoing",
  relation: EdgeType,
  entry: ReturnType<typeof ref>,
): void {
  const edges = ((t as Draft<Thing>).edges ??= {});
  const side = (edges[direction] ??= {});
  (side[relation] ??= []).push(entry);
}

// plan wires a parent and its children together and returns the forest that holds
// them, so a specimen is one call plus its focus id.
function plan(parent: Thing, children: Thing[], childNodes?: TreeNode[]): Forest {
  for (const child of children) contains(parent, child);
  return [node(parent, childNodes ?? children.map((c) => node(c)))];
}

// --- the node specimens (sections 1, 2 and 6) ---

// Card renders one node with its caption. The node model comes from the same
// derivation the graph uses.
function Card(props: { label: string; note: string; node: TreeNode; inside?: string[] }) {
  const inside = () => new Set(props.inside?.map(tid) ?? [props.node.thing.id]);
  return (
    <div class={styles.card}>
      <div class={styles.cardLabel}>{props.label}</div>
      <GraphNodeCard node={buildNodeModel(props.node, inside())} />
      <div class={styles.cardNote}>{props.note}</div>
    </div>
  );
}

function Types() {
  const task = thing({ id: tid("t-task"), title: "Order branches by recent edits and comments" });
  const smallPlan = thing({ id: tid("t-plan"), title: "Make search find things", type: "plan" });
  const deepPlan = thing({
    id: tid("t-deep"),
    title: "Make tool and prose match docs/WORKFLOW",
    type: "plan",
  });
  const noteThing = thing({
    id: tid("t-note"),
    title: "Search recall is too high and the tree drowns the hit",
    type: "note",
    subtype: "idea",
    frontier: "open",
    updated_at: ISO(21),
  });
  return (
    <Grid>
      <Card
        label="task"
        note="No chip: it is queued, and no children, so no strip."
        node={node(task)}
      />
      <Card
        label="plan"
        note="Squared chip with the type mark, plus the child strip. Rolls up its own subtree."
        node={node(smallPlan, openChildren("t-plan", 3))}
      />
      <Card
        label="plan, deep"
        note="Over five children the strip caps at five segments, filled proportionally; the count carries the truth."
        node={node(deepPlan, mixedChildren("t-deep", 31, 12))}
      />
      <Card
        label="note"
        note="Dashed chip, dimmed title, and its own meta line. Notes never carry goals and never block a plan."
        node={node(noteThing)}
      />
    </Grid>
  );
}

// openChildren builds n plain open children — enough to give a parent a strip.
function openChildren(prefix: string, n: number): TreeNode[] {
  return Array.from({ length: n }, (_, i) =>
    node(thing({ id: tid(`${prefix}-c${i}`), title: `child ${i + 1}` })),
  );
}

// mixedChildren builds n children of which `done` are done, so the strip fills
// proportionally.
function mixedChildren(prefix: string, n: number, done: number): TreeNode[] {
  return Array.from({ length: n }, (_, i) =>
    node(
      thing({
        id: tid(`${prefix}-m${i}`),
        title: `child ${i + 1}`,
        status: i < done ? "done" : "open",
        frontier: i < done ? "done" : "blocked",
      }),
    ),
  );
}

function States() {
  return (
    <Grid>
      <Card
        label="blocked"
        note="No mark, neutral border. Most of the graph. Waiting its turn is not a problem, so it gets no colour."
        node={node(
          thing({
            id: tid("s-queued"),
            title: "Keep prerequisite threads together in sibling order",
          }),
        )}
      />
      <Card
        label="ready"
        note="A green ring with nothing in it: no obstacle, nobody on it. Exactly what `things ready` would hand back."
        node={node(
          thing({
            id: tid("s-ready"),
            title: "Confirm the three forest surfaces and update the doc",
            frontier: "ready",
          }),
        )}
      />
      <Card
        label="claimed"
        note="Pulsing dot, blue border. The holder and the elapsed time have no backing yet, so that line is hatched."
        node={node(
          thing({
            id: tid("s-claimed"),
            title: "Order branches by recent edits",
            frontier: "ready",
            claimed: true,
          }),
        )}
      />
      <Card
        label="reviewable"
        note="Half-circle in amber — the only colour that means you, and the only state nobody but you can move."
        node={node(
          thing({
            id: tid("s-review"),
            title: "Re-walk the goals against what shipped",
            frontier: "reviewable",
          }),
        )}
      />
      <Card
        label="done"
        note="Check, dimmed green. Recedes without disappearing."
        node={node(
          thing({
            id: tid("s-done"),
            title: "Squash migrations + rebuild DB to a clean baseline",
            status: "done",
            frontier: "done",
          }),
        )}
      />
      <Card
        label="canceled"
        note="Struck through, dashed, dimmest. Stays in the graph so the topology still explains itself."
        node={node(
          thing({
            id: tid("s-cancel"),
            title: "Sort the review queue by recency",
            status: "canceled",
            frontier: "canceled",
          }),
        )}
      />
    </Grid>
  );
}

// WhyBlocked is the section the outside-blocker rule is graded against. Each card
// carries one reason type and says what must and must not happen — the classification
// is by reason type first, and only `open_blocker` gets a membership test.
function WhyBlocked() {
  return (
    <Grid>
      <Card
        label="ancestor_blocker"
        note="MUST carry the line. The reason names the blocker to go land, which gates a live ancestor's whole subtree — outside this plan by construction, so there is no test to run."
        node={node(
          thing({
            id: tid("w-ancestor-blocker"),
            title: "Make terminal things reachable everywhere but the list",
            frontier_reasons: [{ type: "ancestor_blocker", thing_id: tid("other-thing") }],
          }),
        )}
      />
      <Card
        label="ancestor_unapproved"
        note="MUST NOT. The reason names the ancestor plan, never something inside this node's own subtree. A membership test would read it as outside and mark a node waiting on its parent's goals as snagged."
        node={node(
          thing({
            id: tid("w-ancestor-unapproved"),
            title: "Rebuild the detail pane as a document with a rail",
            frontier_reasons: [{ type: "ancestor_unapproved", thing_id: tid("the-parent-plan") }],
          }),
        )}
      />
      <Card
        label="goal_unapproved"
        note="MUST NOT. The reason names a goal id, not a thing — it can never be found in the forest, so a membership test could never place it inside. A node blocked only by its own unsettled goals is not blocked from outside."
        node={node(
          thing({
            id: tid("w-goal-unapproved"),
            title: "Build the focused graph",
            frontier_reasons: [{ type: "goal_unapproved", thing_id: tid("a-goal-id") }],
          }),
        )}
      />
      <Card
        label="open_blocker, inside"
        note="MUST NOT. The blocker is a sibling in this plan, so it is not outside it. This is the one reason that gets a membership test."
        inside={["w-open-inside", "a-sibling"]}
        node={node(
          thing({
            id: tid("w-open-inside"),
            title: "Make the palette the only way to find one thing",
            frontier_reasons: [{ type: "open_blocker", thing_id: tid("a-sibling") }],
          }),
        )}
      />
      <Card
        label="open_blocker, outside"
        note="MUST carry the line. Same reason type, but the blocker is not in the plan."
        inside={["w-open-outside"]}
        node={node(
          thing({
            id: tid("w-open-outside"),
            title: "Bring the web toolchain up to date before rebuilding on it",
            frontier_reasons: [{ type: "open_blocker", thing_id: tid("somewhere-else") }],
          }),
        )}
      />
      <Card
        label="no_goals + open_child"
        note="MUST NOT. no_goals names the node itself and open_child names its child: both routine, neither an outside blocker."
        node={node(
          thing({
            id: tid("w-routine"),
            title: "Land the redesigned dashboard: ranked list, document detail, focused graph",
            type: "plan",
            frontier_reasons: [
              { type: "no_goals", thing_id: tid("w-routine") },
              { type: "open_child", thing_id: tid("w-routine-c0") },
            ],
          }),
          openChildren("w-routine", 2),
        )}
      />
    </Grid>
  );
}

// --- the graph specimens (sections 3, 4 and 5) ---

function Case(props: { label: string; note: string; forest: Forest; focus: number }) {
  return (
    <div class={styles.case}>
      <div class={styles.cardLabel}>{props.label}</div>
      <Graph forest={props.forest} id={props.focus} onNavigate={() => undefined} />
      <div class={styles.cardNote}>{props.note}</div>
    </div>
  );
}

// chainCase and friends each build one topology out of a focused plan and its
// children, wired with `blocks` edges.
function Topology() {
  return (
    <>
      <Case {...chainCase()} />
      <Case {...fanOutCase()} />
      <Case {...fanInCase()} />
      <Case {...diamondCase()} />
      <Case {...independentCase()} />
      <Case {...nestedCase()} />
    </>
  );
}

function chainCase() {
  const parent = thing({ id: tid("c-p"), title: "Ship the signup flow", type: "plan" });
  const a = thing({
    id: tid("c-a"),
    title: "Schema + migration",
    status: "done",
    frontier: "done",
  });
  const b = thing({ id: tid("c-b"), title: "Signup endpoint", frontier: "ready" });
  const c = thing({ id: tid("c-c"), title: "Confirmation email" });
  blocks(a, b);
  blocks(b, c);
  return {
    label: "chain",
    note: "Strict order: each waits on the one before. One rank per step, one edge between them.",
    forest: plan(parent, [a, b, c]),
    focus: parent.id,
  };
}

function fanOutCase() {
  const parent = thing({
    id: tid("fo-p"),
    title: "Make tool and prose match docs/WORKFLOW",
    type: "plan",
  });
  const a = thing({
    id: tid("fo-a"),
    title: "Audit the shipped skills against prime",
    status: "done",
    frontier: "done",
  });
  const b = thing({ id: tid("fo-b"), title: "Replace the stale traps", frontier: "ready" });
  const c = thing({ id: tid("fo-c"), title: "Make the instruction match the tool" });
  const d = thing({ id: tid("fo-d"), title: "Move classification into core", frontier: "ready" });
  for (const t of [b, c, d]) blocks(a, t);
  return {
    label: "fan-out 1 → 3",
    note: "One prerequisite unblocks three; they run in parallel. Three edges leave it, one per target.",
    forest: plan(parent, [a, b, c, d]),
    focus: parent.id,
  };
}

function fanInCase() {
  const parent = thing({ id: tid("fi-p"), title: "Close out the docs refresh", type: "plan" });
  const a = thing({
    id: tid("fi-a"),
    title: "Replace the stale traps",
    status: "done",
    frontier: "done",
  });
  const b = thing({
    id: tid("fi-b"),
    title: "Make the instruction match",
    status: "done",
    frontier: "done",
  });
  const c = thing({
    id: tid("fi-c"),
    title: "Move classification into core",
    status: "done",
    frontier: "done",
  });
  const d = thing({
    id: tid("fi-d"),
    title: "Re-walk the goals against what shipped",
    frontier: "reviewable",
  });
  for (const t of [a, b, c]) blocks(t, d);
  return {
    label: "fan-in 3 → 1",
    note: "A join: the last step waits on all three. Three edges arrive, each drawn its whole length.",
    forest: plan(parent, [a, b, c, d]),
    focus: parent.id,
  };
}

function diamondCase() {
  const parent = thing({
    id: tid("d-p"),
    title: "Sort the forest by the signals you scan for",
    type: "plan",
  });
  const a = thing({
    id: tid("d-a"),
    title: "Order branches by recent edits",
    frontier: "ready",
    claimed: true,
  });
  const b = thing({ id: tid("d-b"), title: "Keep prerequisite threads together" });
  const c = thing({ id: tid("d-c"), title: "Confirm the three forest surfaces" });
  const d = thing({ id: tid("d-d"), title: "Re-walk the goals", frontier: "reviewable" });
  blocks(a, b);
  blocks(a, c);
  blocks(b, d);
  blocks(c, d);
  return {
    label: "diamond 1 → 2 → 1",
    note: "The common case in this repo: branch, then join before review. Four edges, four strokes.",
    forest: plan(parent, [a, b, c, d]),
    focus: parent.id,
  };
}

function independentCase() {
  const parent = thing({ id: tid("i-p"), title: "Scope hygiene", type: "plan" });
  const a = thing({
    id: tid("i-a"),
    title: "things scope list — survey what exists",
    frontier: "ready",
  });
  const b = thing({
    id: tid("i-b"),
    title: "THINGS_PROJECT mangles a scope id",
    frontier: "ready",
  });
  return {
    label: "independent",
    note: "No edges between them: both pickable now, and the order is the sort's business. They grid instead of ranking.",
    forest: plan(parent, [a, b]),
    focus: parent.id,
  };
}

function nestedCase() {
  const parent = thing({ id: tid("n-p"), title: "Refresh the docs", type: "plan" });
  const a = thing({
    id: tid("n-a"),
    title: "Audit the shipped skills",
    status: "done",
    frontier: "done",
  });
  const b = thing({ id: tid("n-b"), title: "Make the instruction match the tool", type: "plan" });
  const c = thing({ id: tid("n-c"), title: "Ship the docs refresh", frontier: "reviewable" });
  blocks(a, b);
  blocks(b, c);
  return {
    label: "nested plan inside a plan",
    note: "A child that could have been asked for on its own is a plan, carrying its own goals — the strip shows its subtree.",
    forest: plan(parent, [a, b, c], [node(a), node(b, mixedChildren("n-b", 31, 12)), node(c)]),
    focus: parent.id,
  };
}

function OutsideTheBox() {
  return (
    <>
      <Case {...planFocusedCase()} />
      <Case {...taskFocusedCase()} />
      <Case {...noteFocusedCase()} />
    </>
  );
}

// planFocusedCase is the shape the detail pane draws most of the time: the parent as
// a chip above, upstream left, children contained, downstream right.
function planFocusedCase() {
  const grandparent = thing({ id: tid("pf-gp"), title: "forest ordering", type: "plan" });
  const focus = thing({
    id: tid("pf-p"),
    title: "Sort the forest by the signals you actually scan for",
    type: "plan",
  });
  const up = thing({
    id: tid("pf-up"),
    title: "Squash migrations + rebuild DB",
    status: "done",
    frontier: "done",
  });
  const down = thing({ id: tid("pf-down"), title: "Make search find things", type: "plan" });
  const a = thing({
    id: tid("pf-a"),
    title: "Order branches by recent edits",
    frontier: "ready",
    claimed: true,
  });
  const b = thing({
    id: tid("pf-b"),
    title: "Keep prerequisite threads together in sibling order",
  });
  const c = thing({ id: tid("pf-c"), title: "Confirm the three forest surfaces" });
  contains(grandparent, focus);
  blocks(up, focus);
  blocks(focus, down);
  blocks(a, b);
  blocks(a, c);
  return {
    label: "plan focused",
    note: "Parent as a chip above; upstream left, downstream right, children contained. The same three edges whatever you focus.",
    forest: [
      node(grandparent, [node(focus, [node(a), node(b), node(c)])]),
      node(down, openChildren("pf-down", 3)),
    ],
    focus: focus.id,
  };
}

// taskFocusedCase: a childless task borrows its container. Siblings dim, the focused
// task carries the ring, and the box label links to the plan.
function taskFocusedCase() {
  const parent = thing({
    id: tid("tf-p"),
    title: "Sort the forest by the signals you scan for",
    type: "plan",
  });
  const focus = thing({
    id: tid("tf-a"),
    title: "Order branches by recent edits",
    frontier: "ready",
    claimed: true,
  });
  const b = thing({ id: tid("tf-b"), title: "Keep prerequisite threads together" });
  const c = thing({ id: tid("tf-c"), title: "Confirm the three forest surfaces" });
  const up = thing({
    id: tid("tf-up"),
    title: "Squash migrations",
    status: "done",
    frontier: "done",
  });
  blocks(up, focus);
  blocks(focus, b);
  blocks(focus, c);
  return {
    label: "task focused",
    note: "The containing plan becomes the box, siblings dim, and the focused task carries a ring. The label navigates to the plan.",
    forest: plan(parent, [focus, b, c]),
    focus: focus.id,
  };
}

function noteFocusedCase() {
  const parent = thing({ id: tid("nf-p"), title: "Make search find things", type: "plan" });
  const focus = thing({
    id: tid("nf-n"),
    title: "Search recall is too high and the tree drowns the hit",
    type: "note",
    subtype: "idea",
    frontier: "open",
    updated_at: ISO(21),
  });
  return {
    label: "note focused",
    note: "A note has no dependencies and blocks nothing — only its home. It never gets a lane.",
    forest: plan(parent, [focus]),
    focus: focus.id,
  };
}

function EdgeCases() {
  return (
    <>
      <Case {...emptyPlanCase()} />
      <Case {...oneChildCase()} />
      <Case {...orphanCase()} />
      <Case {...longTitleCase()} />
      <Case {...manyDownstreamCase()} />
      <Case {...closedContainerCase()} />
      <Case {...closedParentCase()} />
    </>
  );
}

function emptyPlanCase() {
  const p = thing({
    id: tid("e-empty"),
    title: "Make the dashboard the surface you run work from",
    type: "plan",
  });
  return {
    label: "empty plan",
    note: "Planning has not decomposed it. The box still draws, with a dashed placeholder, so the state is legible.",
    forest: [node(p)],
    focus: p.id,
  };
}

function oneChildCase() {
  const p = thing({ id: tid("e-one"), title: "Speed up the test suite", type: "plan" });
  const a = thing({
    id: tid("e-one-a"),
    title: "openTestDB clones a once-migrated schema",
    frontier: "ready",
  });
  return {
    label: "one child",
    note: "No edges to draw; the box carries the containment on its own.",
    forest: plan(p, [a]),
    focus: p.id,
  };
}

function orphanCase() {
  const n = thing({
    id: tid("e-orphan"),
    title: "Timestamps are string, not time.Time, across the API",
    type: "note",
    subtype: "defect",
    frontier: "open",
    updated_at: ISO(21),
  });
  return {
    label: "orphan",
    note: "Root-level note, nothing attached. No box chrome — claiming containment that isn't there would be a lie. The graph is one node and says so.",
    forest: [node(n)],
    focus: n.id,
  };
}

function longTitleCase() {
  const p = thing({ id: tid("e-long"), title: "Filing finished work", type: "plan" });
  const a = thing({
    id: tid("e-long-a"),
    title:
      "Filing finished work is held to exactly the same bar as the plan that asked for it, THINGS_PROJECT included",
    frontier: "ready",
  });
  const b = thing({
    id: tid("e-long-b"),
    title: "A title this long on a node that also carries a meta line has three lines, not four",
    frontier_reasons: [{ type: "ancestor_blocker", thing_id: tid("elsewhere") }],
  });
  return {
    label: "four-line title",
    note: 'The node fits four lines at 12.5/1.3; a fifth clips, which reads as "there is more" — the cue to open it. The node beside it carries a meta line, so its title height derives to three lines instead. Neither clips its extras.',
    forest: plan(p, [a, b]),
    focus: p.id,
  };
}

function manyDownstreamCase() {
  const p = thing({ id: tid("e-many"), title: "Order branches by recent edits", type: "plan" });
  const d1 = thing({ id: tid("e-many-1"), title: "Keep prerequisite threads together" });
  const d2 = thing({ id: tid("e-many-2"), title: "Confirm the three forest surfaces" });
  const d3 = thing({
    id: tid("e-many-3"),
    title: "Sort the review queue",
    status: "canceled",
    frontier: "canceled",
  });
  const d4 = thing({ id: tid("e-many-4"), title: "Rewrite the workflow doc around the loop" });
  for (const d of [d1, d2, d3, d4]) blocks(p, d);
  return {
    label: "many downstream",
    note: "A canceled dependent stays drawn: it explains why the fan looked wider yesterday. These neighbours are not in the loaded forest, so they draw from their edge refs — a title and a status, nothing invented.",
    forest: [node(p, openChildren("e-many", 2))],
    focus: p.id,
  };
}

// closedContainerCase and closedParentCase are the two ways a closed container shows
// up, and which one you get is not a choice: a thing with no children of its own
// borrows its container and only the box label names it; a thing with children keeps
// its own box and the parent becomes the chip above.
function closedContainerCase() {
  const closed = thing({
    id: tid("e-closed"),
    title: "Repo docs take back the rules that leaked into every project",
    type: "plan",
    status: "done",
    frontier: "done",
  });
  const focus = thing({
    id: tid("e-closed-n"),
    title: "prime verifying doesn't say how to verify work that lands later",
    type: "note",
    subtype: "defect",
    status: "done",
    frontier: "done",
    updated_at: ISO(9),
  });
  return {
    label: "closed container",
    note: "A note filed under a finished plan. The list shows live work only, so this label is how that plan is reached — and it says DONE, because `ATTACHED TO · <title> ↗` alone reads like live context.",
    forest: plan(closed, [focus]),
    focus: focus.id,
  };
}

function closedParentCase() {
  const closed = thing({
    id: tid("e-cp"),
    title: "Milestone 2: publish deployment state through owned keys",
    type: "plan",
    status: "canceled",
    frontier: "canceled",
  });
  const focus = thing({
    id: tid("e-cp-t"),
    title: "Wire the publisher into the runtime",
    type: "plan",
  });
  const a = thing({
    id: tid("e-cp-a"),
    title: "Record the publication metadata",
    frontier: "ready",
  });
  contains(closed, focus);
  return {
    label: "closed parent",
    note: "The focused plan has children, so it keeps its own box and the parent is the chip above. A canceled container recedes and is struck, and stays as clickable as a live one.",
    forest: [node(closed, [node(focus, [node(a)])])],
    focus: focus.id,
  };
}

// --- the sheet ---

function Grid(props: { children: JSX.Element }) {
  return <div class={styles.grid}>{props.children}</div>;
}

function Section(props: { n: number; title: string; children: JSX.Element }) {
  return (
    <section class={styles.section}>
      <div class={styles.sectionHead}>
        <span class={styles.sectionLabel}>
          {props.n} · {props.title}
        </span>
        <span class={styles.rule} />
      </div>
      {props.children}
    </section>
  );
}

export function Specimen() {
  return (
    <div class={styles.sheet}>
      <header class={styles.head}>
        <h1 class={styles.title}>Focused graph — full specimen</h1>
        <span class={styles.formula}>
          node {NODE_WIDTH}×{NODE_HEIGHT} · dagre nodesep {NODE_SEP} · ranksep {RANK_SEP} · laid out
          once, scaled to fit
        </span>
      </header>
      <p class={styles.intro}>
        Hand-written fixtures through the production path: <code>buildGraph</code> and{" "}
        <code>buildNodeModel</code>, then the same components the detail pane renders. Hover any
        corner chip — it names the state in the model's own word, the same word the list markers
        use.
      </p>
      <Section n={1} title="TYPES — shape of the corner chip, not colour">
        <Types />
      </Section>
      <Section n={2} title="STATES — the model's own words, one hue each">
        <States />
      </Section>
      <Section n={3} title="TOPOLOGY — every shape the plan can take">
        <Topology />
      </Section>
      <Section n={4} title="WHAT SITS OUTSIDE THE BOX — the three edges that matter">
        <OutsideTheBox />
      </Section>
      <Section n={5} title="EDGE CASES">
        <EdgeCases />
      </Section>
      <Section n={6} title="WHY BLOCKED — the frontier reason decides, not a membership test">
        <WhyBlocked />
      </Section>
    </div>
  );
}
