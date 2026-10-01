import { describe, expect, it } from "vitest";
import {
  edgeGroups,
  goalStateSummary,
  goalStateToken,
  initials,
  nameForReasons,
  pillState,
  relatedKind,
  stampMeta,
  transitionOrnament,
} from "./Detail";
import { buildRow } from "../forest";
import { terminalMark } from "../state";
import type { Forest, Thing } from "../types";
import { tid, tname } from "../fixtureIds";

const base = {
  id: tid("self"),
  title: "Self",
  body: "",
  status: "open",
  type: "plan",
  created_at: "",
  updated_at: "",
} as unknown as Thing;

function thing(over: Partial<Thing>): Thing {
  return { ...base, ...over } as Thing;
}

// The state pill must say what the list's row marker says, so it reads through
// state.ts rather than deriving a second answer.
describe("pillState", () => {
  it("takes the row's composed marker and its colour", () => {
    // A plan holding a ready child composes to `ready` even though the plan's own
    // frontier is `blocked` — the pill has to show that same composition.
    const plan = thing({ id: tid("p"), frontier: "blocked" });
    const row = buildRow({
      thing: plan,
      children: [{ thing: thing({ id: tid("k"), type: "task", frontier: "ready" }), children: [] }],
    });
    expect(pillState(plan, row)).toEqual({ word: "ready", color: "--state-ready", claimed: false });
  });

  it("carries the claim so the pill can pulse", () => {
    const claimed = thing({ id: tid("p"), frontier: "ready", claimed: true });
    const row = buildRow({ thing: claimed, children: [] });
    expect(pillState(claimed, row)).toEqual({
      word: "claimed",
      color: "--state-working",
      claimed: true,
    });
  });

  it("composes over a childless node when the thing has no row", () => {
    // A thing outside the loaded forest has no row, and no subtree here either.
    const reviewable = thing({ frontier: "reviewable" });
    expect(pillState(reviewable, undefined).word).toBe("reviewable");
  });

  it("shows a terminal thing's own word, quietly, rather than blocked by elimination", () => {
    expect(pillState(thing({ status: "done", frontier: "done" }), undefined)).toEqual({
      word: "done",
      color: "--fg-dim",
      claimed: false,
    });
    expect(pillState(thing({ status: "canceled", frontier: "canceled" }), undefined).word).toBe(
      "canceled",
    );
  });

  it("shows a live note its own word, quietly, rather than blocked by elimination", () => {
    // A note's frontier is `open`, which matches none of composeState's three
    // named states, so without the note case this falls through to `blocked` —
    // false, since a note is not work and cannot be blocked by anything.
    const note = thing({ type: "note", status: "open", frontier: "open" });
    expect(pillState(note, undefined)).toEqual({ word: "open", color: "--fg-dim", claimed: false });
  });
});

describe("goalStateSummary", () => {
  it("counts the states furthest-first, naming only the ones with members", () => {
    const goals = [
      { state: "declared" },
      { state: "achieved" },
      { state: "declared" },
    ] as unknown as NonNullable<Thing["goals"]>;
    expect(goalStateSummary(goals)).toBe("1 achieved · 2 declared");
  });

  it("keeps an unrecognized state visible instead of dropping it", () => {
    const goals = [{ state: "approved" }, { state: "invented" }] as unknown as NonNullable<
      Thing["goals"]
    >;
    expect(goalStateSummary(goals)).toBe("1 approved · 1 invented");
  });
});

describe("goalStateToken", () => {
  it("maps each state to its own goal-state colour token", () => {
    expect(goalStateToken("declared")).toBe("goal-declared");
    expect(goalStateToken("approved")).toBe("goal-approved");
    expect(goalStateToken("achieved")).toBe("goal-achieved");
  });

  it("falls back to fg-dim for an unrecognized state", () => {
    expect(goalStateToken("unmet")).toBe("fg-dim");
  });
});

// The stamp line is where a verdict the derived state hides has to stay visible:
// `unmet` reads approved and `rejected` reads declared (internal/db/views/goals_current.sql).
describe("stampMeta", () => {
  const stamped = {
    state: "approved",
    verdict: "approved",
    stamp_actor: "md",
    stamped_at: "2026-07-01T00:00:00.000Z",
  } as NonNullable<Thing["goals"]>[number];

  it("names the actor and when, and leaves out a verdict the state already says", () => {
    expect(stampMeta(0, stamped)).toMatch(/^md · /);
    expect(stampMeta(0, stamped)).not.toContain("approved");
  });

  it("leads with a verdict the derived state hides", () => {
    expect(stampMeta(0, { ...stamped, verdict: "unmet" })).toMatch(/^unmet · md · /);
  });

  it("carries whichever parts the stamp has", () => {
    expect(stampMeta(0, { ...stamped, stamp_actor: undefined })).not.toContain("md");
    expect(stampMeta(0, { ...stamped, verdict: undefined, stamped_at: undefined })).toBe("md");
  });
});

describe("initials", () => {
  it("takes two lowercase characters from the author", () => {
    expect(initials("md")).toBe("md");
    expect(initials("claude-code_2-1-220_agent")).toBe("cl");
  });

  it("falls back to a neutral mark for an absent author", () => {
    expect(initials(undefined)).toBe("··");
    expect(initials("  ")).toBe("··");
  });
});

describe("relatedKind", () => {
  it("says what a neighbour is and why it is beside this one", () => {
    expect(relatedKind("plan", null)).toBe("plan · same tag");
  });

  it("appends a closed neighbour's mark, so the rail says what the list would omit", () => {
    expect(relatedKind("plan", terminalMark("done"))).toBe("plan · same tag · ✓ done");
    expect(relatedKind("note", terminalMark("canceled"))).toBe("note · same tag · ✕ canceled");
  });
});

describe("edgeGroups", () => {
  const ref = (name: string, title: string, status = "open") => ({ id: tid(name), title, status });
  const withEdges = (outgoing: object, incoming: object): Thing =>
    thing({ edges: { outgoing, incoming } } as Partial<Thing>);
  const shape = (t: Thing) => edgeGroups(t).map((g) => [g.label, g.refs.map((r) => tname(r.id))]);

  it("names containment from this thing's side rather than arrowing it", () => {
    // `→ child_of` reads either way round; `parent` and `children` do not.
    expect(
      shape(
        withEdges(
          { child_of: [ref("up", "The plan above")] },
          { child_of: [ref("down", "A step in it")] },
        ),
      ),
    ).toEqual([
      ["parent", ["up"]],
      ["children", ["down"]],
    ]);
  });

  it("orders the groups the way you'd picture them: containment, lineage, then loose", () => {
    const groups = shape(
      withEdges(
        {
          relates_to: [ref("r", "Related")],
          child_of: [ref("p", "Parent")],
          duplicate_of: [ref("d", "Dupe")],
        },
        { supersedes: [ref("s", "Replaced this")], child_of: [ref("c", "Child")] },
      ),
    );
    expect(groups.map((g) => g[0])).toEqual([
      "parent",
      "children",
      "superseded by",
      "duplicate of",
      "relates to",
    ]);
  });

  it("puts the live neighbours above the finished ones in every group", () => {
    // The row you can act on must not sit under a plan's whole finished history —
    // which on this repo's biggest plan is seventeen rows of it.
    const groups = shape(
      withEdges(
        {},
        {
          child_of: [
            ref("a", "Done first", "done"),
            ref("b", "Still open"),
            ref("c", "Abandoned", "canceled"),
            ref("d", "Also open"),
          ],
        },
      ),
    );
    expect(groups).toEqual([["children", ["b", "d", "a", "c"]]]);
  });

  it("lists a finished child at all — this rail is the only place that does", () => {
    const groups = edgeGroups(
      withEdges({}, { child_of: [ref("gone", "Landed ages ago", "done")] }),
    );
    expect(groups).toHaveLength(1);
    expect(terminalMark(groups[0].refs[0].status)).toEqual(terminalMark("done"));
  });

  it("merges relates_to's two directions, because the relation reads the same either way", () => {
    expect(
      shape(
        withEdges(
          { relates_to: [ref("out", "One side")] },
          { relates_to: [ref("in", "The other")] },
        ),
      ),
    ).toEqual([["relates to", ["out", "in"]]]);
  });

  it("leaves `blocks` to the graph, which draws it either side of the box", () => {
    expect(
      shape(
        withEdges(
          { blocks: [ref("x", "Unblocked by this")] },
          { blocks: [ref("y", "Waiting on this")] },
        ),
      ),
    ).toEqual([]);
  });

  it("still shows an edge type nobody has placed, after the ones that are placed", () => {
    // An unlisted type should surface as an unplaced group rather than vanish.
    const groups = shape(
      withEdges({ child_of: [ref("p", "Parent")], invented: [ref("z", "Novel")] }, {}),
    );
    expect(groups).toEqual([
      ["parent", ["p"]],
      ["→ invented", ["z"]],
    ]);
  });

  it("has nothing to list for a thing with no edges", () => {
    expect(edgeGroups(thing({}))).toEqual([]);
  });
});

// comment builds a comment with only the fields transitionOrnament reads.
const comment = (over: object) =>
  ({ id: 1, body: "", created_at: "", ...over }) as NonNullable<Thing["comments"]>[number];

describe("transitionOrnament", () => {
  it("names both ends of a status change", () => {
    expect(transitionOrnament(comment({ from_status: "open", to_status: "done" }))).toBe(
      "open → done",
    );
  });

  it("drops the prefix when there is no from status (terminal on create)", () => {
    expect(transitionOrnament(comment({ to_status: "canceled" }))).toBe("canceled");
  });
});

// nameForReasons resolves a frontier reason's thing_id to a display name from the
// composed detail plus the loaded forest. Goals stay out of it: a goal's number
// isn't a thing id.
describe("nameForReasons", () => {
  it("names an edge neighbor (any direction) by its title", () => {
    const t = thing({
      edges: {
        incoming: { child_of: [{ id: tid("kid"), title: "Child work", status: "open" }] },
        outgoing: { blocks: [{ id: tid("blk"), title: "Blocker", status: "open" }] },
      },
    });
    const m = nameForReasons(t);
    expect(m.get(tid("kid"))).toBe("Child work");
    expect(m.get(tid("blk"))).toBe("Blocker");
  });

  it("leaves goals out: a goal's number is not a thing id", () => {
    // goal_unapproved names a goal by its number within the thing, and goal 1 and
    // thing #1 are different rows, so goals never enter the thing-id lookup.
    const t = thing({
      goals: [
        {
          id: 1,
          outcome: "The thing works",
          verification: "",
          state: "declared",
          position: 1,
          thing_id: tid("self"),
          created_at: "",
        },
      ],
    });
    expect([...nameForReasons(t).values()]).not.toContain("The thing works");
  });

  it("names the thing itself (a no_goals reason's id) by its own title", () => {
    expect(nameForReasons(base).get(tid("self"))).toBe("Self");
  });

  it("names a gating ancestor (an ancestor_unapproved reason's id) from inherited context", () => {
    // The gating ancestor can be several child_of hops up, so it is not in
    // thing.edges — inherited_context is the only source that carries it.
    const t = thing({
      inherited_context: [
        { id: tid("gp"), title: "Unshaped Plan", body: "" },
        { id: tid("note"), title: "A Note", body: "", kind: "comment" },
      ],
    });
    const m = nameForReasons(t);
    expect(m.get(tid("gp"))).toBe("Unshaped Plan");
    expect(m.get(tid("note"))).toBeUndefined();
  });

  it("names an ancestor's blocker from the forest, the only source that carries it", () => {
    // 6vv7ny42r0d1wwj4: an ancestor_blocker's thing_id is a blocker OF an
    // ancestor, so it is neither an edge neighbor of this thing nor an ancestor of
    // it, and every payload-only source misses it.
    const forest: Forest = [
      {
        thing: thing({ id: tid("root"), title: "Root plan" }),
        children: [
          {
            thing: thing({ id: tid("blocker-of-parent"), title: "Waiting on review" }),
            children: [],
          },
        ],
      },
    ];
    expect(nameForReasons(base, forest).get(tid("blocker-of-parent"))).toBe("Waiting on review");
  });

  it("has no entry for an unknown id (caller falls back to the bare id)", () => {
    expect(nameForReasons(base).get(tid("missing"))).toBeUndefined();
  });
});
