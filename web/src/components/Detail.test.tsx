import { cleanup, fireEvent, render, waitFor } from "@solidjs/testing-library";
import { batch, createSignal } from "solid-js";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Forest, Thing, TreeNode } from "../types";
import { buildRow } from "../forest";
import { Detail } from "./Detail";
import { tid } from "../fixtureIds";

const project = { owner: "md", project: "things" };

// The pane fetches its subject and the status control fetches the status
// vocabulary, so the test stubs fetch and routes by path — the same approach
// StatusControl's own test uses, which keeps api.ts in the exercised path.
function stubFetch(subject: Thing) {
  const json = (body: unknown) =>
    new Response(JSON.stringify(body), { headers: { "Content-Type": "application/json" } });
  vi.stubGlobal(
    "fetch",
    vi.fn((input: string) =>
      Promise.resolve(
        input.endsWith("/api/meta")
          ? json({ statuses: ["open", "done"], frontiers: [], terminal: ["done"] })
          : json(subject),
      ),
    ),
  );
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function thing(over: Partial<Thing> & { id: number; title: string }): Thing {
  return {
    body: "",
    status: "open",
    type: "plan",
    created_at: "2026-07-01T00:00:00.000Z",
    updated_at: "2026-07-01T00:00:00.000Z",
    ...over,
  } as Thing;
}

// The plan under test: goals, a body, tags, a comment, inherited context —
// everything the document and the rail decide what to do with.
const subject = thing({
  id: tid("p1"),
  title: "Land the redesigned dashboard",
  type: "plan",
  subtype: "feature",
  frontier: "blocked",
  tags: ["dashboard"],
  body: "The prose that supports the goals.",
  goals: [
    {
      id: tid("g1"),
      thing_id: tid("p1"),
      outcome: "The detail pane reads as a document",
      verification: "Open a plan and compare with screen A",
      state: "approved",
      position: 1,
      created_at: "2026-07-01T00:00:00.000Z",
      stamp_actor: "md",
      stamped_at: "2026-07-01T00:00:00.000Z",
      verdict: "approved",
    },
  ],
  comments: [
    {
      id: tid("c1"),
      body: "The rail lands with the document.",
      created_by: "md",
      created_at: "2026-07-01T00:00:00.000Z",
      from_status: "open",
      to_status: "done",
    },
  ],
  inherited_context: [
    { id: tid("parent"), title: "Umbrella plan", body: "Inherited guidance prose." },
  ],
});

// The forest the shell has loaded: the plan with a ready child (so its composed
// state is `ready`), a same-tag note, and an untagged one that must not appear.
const forest: Forest = [
  {
    thing: subject,
    children: [
      {
        thing: thing({ id: tid("t1"), title: "A ready task", type: "task", frontier: "ready" }),
        children: [],
      },
    ],
  },
  {
    thing: thing({
      id: tid("n1"),
      title: "Shares the dashboard tag",
      type: "note",
      tags: ["dashboard"],
    }),
    children: [],
  },
  {
    thing: thing({ id: tid("n2"), title: "Shares nothing", type: "note", tags: ["other"] }),
    children: [],
  },
];

function renderDetail(over: { subject?: Thing; forest?: Forest } = {}) {
  const t = over.subject ?? subject;
  const tree = over.forest ?? forest;
  stubFetch(t);
  // The row is the shell's: the composed state of the focused thing's own forest
  // node. undefined when the thing isn't a root of the tree passed in.
  const node = tree.find((n) => n.thing.id === t.id);
  return render(() => (
    <Detail
      project={project}
      id={t.id}
      row={node ? buildRow(node) : undefined}
      forest={tree}
      clock={0}
      version={1}
      onChanged={() => undefined}
      onNavigate={() => undefined}
    />
  ));
}

describe("Detail", () => {
  it("reads as a document: header block, graph, goals, body, then thread", async () => {
    const result = renderDetail();
    await result.findByText("Land the redesigned dashboard");

    const text = result.container.textContent ?? "";
    // The graph's containment box, between the header block and the goals.
    const graph = text.indexOf("THIS PLAN · 1 TASK");
    const goals = text.indexOf("goals ·");
    const outcome = text.indexOf("The detail pane reads as a document");
    const body = text.indexOf("The prose that supports the goals.");
    const comment = text.indexOf("The rail lands with the document.");
    expect(graph).toBeGreaterThan(-1);
    expect(graph).toBeLessThan(goals);
    expect(goals).toBeLessThan(outcome);
    expect(outcome).toBeLessThan(body);
    // The thread is prose and sits with the prose, after the body — not in the rail,
    // where a comment wrapped to about thirty characters a line.
    expect(body).toBeLessThan(comment);
  });

  it("keeps the thread out of the rail", async () => {
    const result = renderDetail();
    await result.findByText("Land the redesigned dashboard");
    const rail = result.getByLabelText("properties, edges and related");
    expect(rail.textContent).toContain("tags");
    expect(rail.textContent).toContain("dashboard");
    expect(rail.textContent).not.toContain("The rail lands with the document.");
    expect(rail.textContent).not.toContain("thread");
  });

  it("shows the state the list shows, not the thing's own frontier", async () => {
    // The plan's own frontier is `blocked`; it holds a ready child, so the list's
    // classifier composes `ready` and the pill must agree with the row marker.
    const result = renderDetail();
    expect(await result.findByText("ready")).toBeTruthy();
    expect(result.queryByText("blocked")).toBeNull();
  });

  it("renders the goal outcome as the headline with its state and verification", async () => {
    const result = renderDetail();
    expect(await result.findByText("The detail pane reads as a document")).toBeTruthy();
    expect(result.getByText("approved")).toBeTruthy();
    expect(result.getByText("verify")).toBeTruthy();
    expect(result.getByText("Open a plan and compare with screen A")).toBeTruthy();
    // "goals · 1 approved", not the handoff's "GOALS · 1 OF 2 APPROVED" — the
    // caption counts states rather than claiming a goal is at a state it isn't.
    expect(result.getByText("goals · 1 approved")).toBeTruthy();
  });

  it("says so when a goal's outcome or verification is empty", async () => {
    // Goals imported from the Go store can carry either as "".
    const goal = subject.goals![0]!;
    const result = renderDetail({
      subject: { ...subject, goals: [{ ...goal, outcome: "", verification: " " }] },
    });
    expect(await result.findByText("no outcome")).toBeTruthy();
    expect(result.getByText("verify")).toBeTruthy();
    expect(result.getByText("none")).toBeTruthy();
  });

  it("lists related things that share a tag, and nothing else", async () => {
    const result = renderDetail();
    expect(await result.findByText("Shares the dashboard tag")).toBeTruthy();
    expect(result.queryByText("Shares nothing")).toBeNull();
    // The subject is never its own neighbour, and its child carries no tags. Scoped
    // to the rail: the child does appear on screen, as a node in the graph, and
    // adjacency is a different question from containment.
    const rail = result.getByLabelText("properties, edges and related");
    expect(rail.textContent).not.toContain("A ready task");
  });

  it("keeps a closed neighbour in the rail, marked and still navigable", async () => {
    // The list drops terminal things; the rail must not. A finished plan beside this
    // one is often the context you want, and it has to read as finished before it is
    // clicked.
    const onNavigate = vi.fn();
    const closed = thing({
      id: tid("d1"),
      title: "A finished plan on the same tag",
      status: "done",
      frontier: "done",
      tags: ["dashboard"],
    });
    stubFetch(subject);
    const tree: Forest = [...forest, { thing: closed, children: [] }];
    const result = render(() => (
      <Detail
        project={project}
        id={subject.id}
        row={buildRow(tree[0])}
        forest={tree}
        clock={0}
        version={1}
        onChanged={() => undefined}
        onNavigate={onNavigate}
      />
    ));

    const item = (await result.findByText("A finished plan on the same tag")).closest("button")!;
    expect(item.className).toContain("relatedTerminal");
    expect(item.textContent).toContain("✓ done");
    fireEvent.click(item);
    expect(onNavigate).toHaveBeenLastCalledWith(tid("d1"));

    // The live neighbour beside it carries neither, so the mark means something.
    const live = result.getByText("Shares the dashboard tag").closest("button")!;
    expect(live.className).not.toContain("relatedTerminal");
    expect(live.textContent).toBe("note · same tagShares the dashboard tag");
  });

  it("renders a non-dependency edge to a terminal thing, marked and navigable", async () => {
    // relates_to (also supersedes, duplicate_of) is neither a dependency edge the
    // graph draws (child_of, blocks) nor a same-tag neighbour Related lists — this
    // is the rail block that gives it a home (cet9f57hmxg6mev7).
    const onNavigate = vi.fn();
    const withEdge: Thing = {
      ...subject,
      edges: {
        outgoing: {
          relates_to: [{ id: tid("r1"), status: "done", title: "A related, finished note" }],
        },
      },
    };
    stubFetch(withEdge);
    const result = render(() => (
      <Detail
        project={project}
        id={withEdge.id}
        row={buildRow(forest[0])}
        forest={forest}
        clock={0}
        version={1}
        onChanged={() => undefined}
        onNavigate={onNavigate}
      />
    ));

    const item = (await result.findByText("A related, finished note")).closest("button")!;
    expect(item.className).toContain("relatedTerminal");
    // The relation is the block's heading now, not a word repeated on every row.
    expect(result.getByText("relates to")).toBeTruthy();
    // The row carries only the terminal glyph, named for a screen reader.
    expect(result.getByRole("img", { name: "done" })).toBeTruthy();
    fireEvent.click(item);
    expect(onNavigate).toHaveBeenLastCalledWith(tid("r1"));
  });

  it("drops the inherited-context section — the parent is one click away", async () => {
    const result = renderDetail();
    await result.findByText("Land the redesigned dashboard");
    expect(result.queryByText("Inherited guidance prose.")).toBeNull();
  });

  it("renders every unwired affordance hatched and inert", async () => {
    const result = renderDetail();
    const edit = (await result.findByRole("button", {
      name: "Edit — not wired up yet",
    })) as HTMLButtonElement;
    expect(edit.disabled).toBe(true);
    expect(edit.className).toContain("not-wired");

    for (const name of [
      "More actions — not wired up yet",
      "Goal actions — not wired up yet",
      "Edit the body — not wired up yet",
    ]) {
      const button = result.getByRole("button", { name }) as HTMLButtonElement;
      expect(button.disabled, name).toBe(true);
      expect(button.className, name).toContain("not-wired");
    }

    // The tag add and composer aren't buttons at all — nothing there is clickable
    // yet — so they carry the hatch and an accessible name.
    for (const label of [
      "adding a tag isn't wired up yet",
      "the comment composer isn't wired up yet",
    ]) {
      expect(result.getByLabelText(label).className, label).toContain("not-wired");
    }
  });

  it("keeps the status select on the existing write path", async () => {
    const result = renderDetail();
    await result.findByText("Land the redesigned dashboard");
    expect(result.getByLabelText("status")).toBeTruthy();
  });

  // The reactivity guards. Solid's failure here is silent: destructure a prop, or
  // read it outside a tracked scope, and the pane keeps rendering the first
  // value forever with nothing to show it went wrong.
  it("re-reads the state pill when the row changes", async () => {
    const ready: TreeNode = { thing: subject, children: [] };
    const claimed: TreeNode = {
      thing: subject,
      children: [
        {
          thing: thing({ id: tid("t1"), title: "A claimed task", type: "task", claimed: true }),
          children: [],
        },
      ],
    };
    const [node, setNode] = createSignal(ready);
    stubFetch(subject);
    const result = render(() => (
      <Detail
        project={project}
        id={subject.id}
        row={buildRow(node())}
        forest={forest}
        clock={0}
        version={1}
        onChanged={() => undefined}
        onNavigate={() => undefined}
      />
    ));
    // The plan's own frontier is `blocked`, so a childless row composes `blocked`.
    expect(await result.findByText("blocked")).toBeTruthy();
    setNode(claimed);
    expect(result.getByText("claimed")).toBeTruthy();
  });

  it("keeps the pill on the displayed thing while the next selection is still fetching", async () => {
    // createResource reports `refreshing` on a source change and its accessor keeps
    // returning the previous value, so a same-scope move P→Q renders P's document for
    // the whole /api/things/Q round-trip — while the shell's row is already Q's.
    // pillState prefers the row, so without the identity check the pill reads Q's word
    // over P's title, goals and body: the one thing the pill must never do.
    //
    // The outgoing plan holds a ready child, so all three answers differ and the
    // assertion can only pass one way: its own composed state is `ready`, the
    // incoming row says `reviewable`, and composing over a childless node — the
    // fallback for a thing that isn't in the forest at all — would say `blocked`,
    // the plan's own frontier.
    const child = thing({
      id: tid("cc"),
      title: "A ready task under it",
      type: "task",
      frontier: "ready",
    });
    const outgoing = thing({ id: tid("pp"), title: "The outgoing plan", frontier: "blocked" });
    const incoming = thing({ id: tid("qq"), title: "The incoming plan", frontier: "reviewable" });
    const tree: Forest = [
      { thing: outgoing, children: [{ thing: child, children: [] }] },
      { thing: incoming, children: [] },
    ];
    // Hold the response for the incoming thing so the refetch window stays open.
    let releaseIncoming = () => undefined as void;
    const json = (body: unknown) =>
      new Response(JSON.stringify(body), { headers: { "Content-Type": "application/json" } });
    vi.stubGlobal(
      "fetch",
      vi.fn((input: string) => {
        if (input.endsWith("/api/meta")) {
          return Promise.resolve(
            json({ statuses: ["open", "done"], frontiers: [], terminal: ["done"] }),
          );
        }
        if (input.endsWith(`/things/${incoming.id}`)) {
          return new Promise<Response>((resolve) => {
            releaseIncoming = () => resolve(json(incoming));
          });
        }
        return Promise.resolve(json(outgoing));
      }),
    );

    const [selID, setSelID] = createSignal(outgoing.id);
    const result = render(() => (
      <Detail
        project={project}
        id={selID()}
        row={buildRow(tree.find((n) => n.thing.id === selID())!)}
        forest={tree}
        clock={0}
        version={1}
        onChanged={() => undefined}
        onNavigate={() => undefined}
      />
    ));
    const pill = () => result.container.querySelector('[class*="statePill"]')?.textContent?.trim();
    await result.findByText("The outgoing plan");
    expect(pill()).toBe("ready");

    setSelID(incoming.id);
    // The document is still the outgoing plan's, so the pill must still be its own —
    // composed over its real subtree, not over an empty child list.
    expect(result.getByText("The outgoing plan")).toBeTruthy();
    expect(pill()).toBe("ready");

    releaseIncoming();
    expect(await result.findByText("The incoming plan")).toBeTruthy();
    expect(pill()).toBe("reviewable");
  });

  it("keeps the pill on the displayed thing's own snapshot while a held selection refetches", async () => {
    // Same id as the outgoing selection above, but this time the *version* is what
    // advances, not the selection: a poll or onChanged's reload can bump props.row
    // and props.forest immediately while re-keying the fetch, and createResource
    // reports `refreshing` on that re-key just as it does on a selection move —
    // thing() keeps returning the old document for the whole round-trip. The pill
    // must still read the snapshot the displayed document came from, not the
    // parent's already-advanced row.
    const child = thing({ id: tid("cc"), title: "A ready task", type: "task", frontier: "ready" });
    const plan = thing({ id: tid("pp"), title: "The plan", frontier: "blocked" });
    const treeV1: Forest = [{ thing: plan, children: [{ thing: child, children: [] }] }];
    // v2's row composes `reviewable` for the same id — the fresher answer the
    // parent would have if it raced ahead of the still-fetching document.
    const reviewableChild = thing({
      id: tid("cc"),
      title: "A ready task",
      type: "task",
      frontier: "reviewable",
    });
    const treeV2: Forest = [{ thing: plan, children: [{ thing: reviewableChild, children: [] }] }];

    let releaseV2 = () => undefined as void;
    const json = (body: unknown) =>
      new Response(JSON.stringify(body), { headers: { "Content-Type": "application/json" } });
    let fetchCount = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn((input: string) => {
        if (input.endsWith("/api/meta")) {
          return Promise.resolve(
            json({ statuses: ["open", "done"], frontiers: [], terminal: ["done"] }),
          );
        }
        fetchCount++;
        if (fetchCount === 1) return Promise.resolve(json(plan));
        // The second fetch (the version bump's refetch) hangs until released, so
        // the refetch window stays open while the parent's row/forest already
        // moved on.
        return new Promise<Response>((resolve) => {
          releaseV2 = () => resolve(json(plan));
        });
      }),
    );

    const [version, setVersion] = createSignal(1);
    const [tree, setTree] = createSignal(treeV1);
    const result = render(() => (
      <Detail
        project={project}
        id={plan.id}
        row={buildRow(tree()[0])}
        forest={tree()}
        clock={0}
        version={version()}
        onChanged={() => undefined}
        onNavigate={() => undefined}
      />
    ));
    const pill = () => result.container.querySelector('[class*="statePill"]')?.textContent?.trim();
    await result.findByText("The plan");
    expect(pill()).toBe("ready");

    // Advance the version and the forest together, in one batch — the way App's
    // load() batches setForest and setDataVersion so both land before anything
    // recomputes. Setting them separately would let the forest update alone
    // recompute stableForest/stableRow while thing.loading is still false from the
    // prior fetch, which is not the shape a real reload takes and would pass for
    // the wrong reason.
    batch(() => {
      setTree(treeV2);
      setVersion(2);
    });
    // The document hasn't caught up yet: the pill must still read the snapshot
    // it was shown under, not the parent's already-advanced `reviewable` row.
    expect(pill()).toBe("ready");

    releaseV2();
    await waitFor(() => expect(pill()).toBe("reviewable"));
  });

  it("re-reads a related item's mark when the forest reloads", async () => {
    // The poll swaps the whole forest, so a neighbour that finished between two polls
    // has to pick up its mark in place — the same silent failure as the pill above.
    const live = thing({
      id: tid("r1"),
      title: "A neighbour on the same tag",
      tags: ["dashboard"],
    });
    const closed = thing({ ...live, status: "done", frontier: "done" });
    const [tree, setTree] = createSignal<Forest>([...forest, { thing: live, children: [] }]);
    stubFetch(subject);
    const result = render(() => (
      <Detail
        project={project}
        id={subject.id}
        row={undefined}
        forest={tree()}
        clock={0}
        version={1}
        onChanged={() => undefined}
        onNavigate={() => undefined}
      />
    ));
    expect(
      (await result.findByText("A neighbour on the same tag")).closest("button")!.textContent,
    ).not.toContain("done");
    setTree([...forest, { thing: closed, children: [] }]);
    const item = result.getByText("A neighbour on the same tag").closest("button")!;
    expect(item.textContent).toContain("✓ done");
    expect(item.className).toContain("relatedTerminal");
  });

  it("advances the relative times when the redraw clock ticks", async () => {
    const [clock, setClock] = createSignal(0);
    const recent = thing({
      ...subject,
      id: tid("p1"),
      title: subject.title,
      comments: [
        {
          id: tid("c1"),
          body: "just filed",
          created_by: "md",
          created_at: new Date().toISOString(),
        },
      ],
    });
    stubFetch(recent);
    const result = render(() => (
      <Detail
        project={project}
        id={recent.id}
        row={undefined}
        forest={forest}
        clock={clock()}
        version={1}
        onChanged={() => undefined}
        onNavigate={() => undefined}
      />
    ));
    expect(await result.findByText("just now")).toBeTruthy();
    // Move the wall clock past a minute, then tick: the label must re-derive.
    vi.setSystemTime(Date.now() + 120_000);
    setClock(1);
    expect(result.getByText("2m ago")).toBeTruthy();
    vi.useRealTimers();
  });

  it("refetches the subject when the data version advances", async () => {
    stubFetch(subject);
    const [version, setVersion] = createSignal(1);
    const result = render(() => (
      <Detail
        project={project}
        id={subject.id}
        row={undefined}
        forest={forest}
        clock={0}
        version={version()}
        onChanged={() => undefined}
        onNavigate={() => undefined}
      />
    ));
    await result.findByText("Land the redesigned dashboard");
    // The next poll brings an edited title through: the pane must show it, not the
    // title it fetched under the old watermark.
    stubFetch(thing({ ...subject, id: tid("p1"), title: "Retitled under a held selection" }));
    setVersion(2);
    expect(await result.findByText("Retitled under a held selection")).toBeTruthy();
  });

  it("shows a placeholder with no selection, and an inline error on a failed fetch", async () => {
    const empty = render(() => (
      <Detail
        project={project}
        id={undefined}
        row={undefined}
        forest={forest}
        clock={0}
        version={1}
        onChanged={() => undefined}
        onNavigate={() => undefined}
      />
    ));
    expect(empty.getByText("(no selection)")).toBeTruthy();
    cleanup();

    // A deleted or stale id must render inline. Reading an errored Solid resource
    // re-throws, so a missed guard here tears the whole shell down to a blank page.
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(new Response('{"error":"no such thing"}', { status: 404 })),
    );
    const failed = render(() => (
      <Detail
        project={project}
        id={tid("gone")}
        row={undefined}
        forest={forest}
        clock={0}
        version={1}
        onChanged={() => undefined}
        onNavigate={() => undefined}
      />
    ));
    await waitFor(() => expect(failed.getByText(/no such thing/)).toBeTruthy());
  });

  it("names an ancestor's blocker by title instead of rendering a bare id", async () => {
    // 6vv7ny42r0d1wwj4, the web half: nothing in the composed payload carries the
    // title of a blocker of an ancestor, so the forest is what names it.
    const blocked = thing({
      id: tid("t9"),
      title: "A blocked task",
      type: "task",
      frontier: "blocked",
      frontier_reasons: [{ thing_id: tid("blk"), type: "ancestor_blocker" }],
    });
    const tree: Forest = [
      {
        thing: thing({ id: tid("root"), title: "Root plan" }),
        children: [
          { thing: blocked, children: [] },
          { thing: thing({ id: tid("blk"), title: "Waiting on review" }), children: [] },
        ],
      },
    ];
    const result = renderDetail({ subject: blocked, forest: tree });
    expect(await result.findByText("ancestor_blocker")).toBeTruthy();
    expect(result.getByRole("button", { name: "Go to Waiting on review" })).toBeTruthy();
  });
});
