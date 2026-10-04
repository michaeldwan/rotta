import { cleanup, fireEvent, render, waitFor } from "@solidjs/testing-library";
import { batch, createSignal } from "solid-js";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Forest, Thing, TreeNode } from "../types";
import { buildRow } from "../forest";
import {
  claimMeta,
  claimTitle,
  Detail,
  edgeGroups,
  goalStateSummary,
  goalStateToken,
  metaText,
  nameForReasons,
  pillState,
  relatedKind,
  stampMeta,
  transitionColor,
  transitionOrnament,
} from "./Detail";
import { terminalMark } from "../state";
import { tid, tname } from "../fixtureIds";

const project = "things";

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

function thing(over: Partial<Thing>): Thing {
  return {
    id: tid("self"),
    title: "Self",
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
      stamp_actor: { user: "md" },
      stamped_at: "2026-07-01T00:00:00.000Z",
      verdict: "approved",
    },
  ],
  comments: [
    {
      id: tid("c1"),
      body: "The rail lands with the document.",
      created_by: { user: "md" },
      created_at: "2026-07-01T00:00:00.000Z",
      from_status: "open",
      to_status: "done",
    },
  ],
  ancestors: [
    {
      id: tid("parent"),
      title: "Umbrella plan",
      type: "plan",
      status: "open",
      summary: "Inherited guidance in brief.",
    },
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

  it("shows the summary collapsed, above the body", async () => {
    const result = renderDetail({ subject: { ...subject, summary: "What the plan is for." } });
    await result.findByText("Land the redesigned dashboard");
    const sections = [...result.container.querySelectorAll("details")];
    expect(sections.map((d) => [d.open, d.querySelector("summary")?.textContent])).toEqual([
      [false, "summary"],
    ]);

    const text = result.container.textContent ?? "";
    const outcome = text.indexOf("The detail pane reads as a document");
    const summary = text.indexOf("What the plan is for.");
    const body = text.indexOf("The prose that supports the goals.");
    expect(outcome).toBeLessThan(summary);
    expect(summary).toBeLessThan(body);
  });

  it("shows no summary section for a thing without a current summary", async () => {
    for (const without of [subject, { ...subject, summary: null }]) {
      const result = renderDetail({ subject: without });
      await result.findByText("Land the redesigned dashboard");
      expect(result.container.querySelector("details")).toBeNull();
      result.unmount();
    }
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
    expect(result.queryByText("Inherited guidance in brief.")).toBeNull();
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
          created_by: { user: "md" },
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

  it("names who holds the thing's claim and for how long, beside the pill", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.parse("2026-07-01T12:04:30.000Z"));
    const claimed = thing({
      id: tid("t1"),
      title: "A claimed task",
      type: "task",
      frontier: "ready",
      claimed: true,
      claim: {
        claimed_by: { agent: "claude-code" },
        claimed_at: "2026-07-01T12:00:00.000Z",
        expires_at: "2026-07-01T12:30:00.000Z",
      },
    });
    const result = renderDetail({ subject: claimed, forest: [{ thing: claimed, children: [] }] });
    const meta = (await result.findByText("claude-code")).closest("[title^='claimed ']")!;
    expect(meta.textContent).toBe("claude-code · 4m");
    expect(meta.getAttribute("title")).toMatch(/^claimed .* · expires /);
    // The pill and its dot stay as they were.
    expect(result.getByText("claimed")).toBeTruthy();
    expect(result.getByLabelText("an agent holds a claim in here")).toBeTruthy();
  });

  it("shows each write's actor by part, with every part in full on hover", async () => {
    const onMaco = {
      user: "md",
      host: "maco",
      agent: "claude-code",
      session: "6f1c2e8a-41b7-4c3e-9d2a-5e8f0b7c9a2b",
    };
    const inPi = {
      user: "md",
      agent: "pi",
      model: "anthropic/claude-opus-4-5",
      session: "01krqnn2mjq1pnf4g7xyzgxbwh",
    };
    const written = thing({
      ...subject,
      created_by: onMaco,
      updated_by: inPi,
      goals: [{ ...subject.goals![0]!, stamp_actor: inPi }],
      comments: [
        { id: tid("c1"), body: "by hand", created_by: { user: "md" }, created_at: "" },
        { id: tid("c2"), body: "through an agent", created_by: onMaco, created_at: "" },
        { id: tid("c3"), body: "nobody recorded", created_at: "" },
      ],
    });
    const result = renderDetail({ subject: written });
    await result.findByText("Land the redesigned dashboard");

    // The rail puts who made the write on its own line under the timestamp.
    const rail = result.getByLabelText("properties, edges and related");
    const names = [...rail.querySelectorAll("[title^='user ']")];
    expect(names.map((n) => n.textContent)).toEqual([
      "md@maco claude-code …7c9a2b",
      "md pi claude-opus-4-5 …zgxbwh",
    ]);
    expect(names[0]!.getAttribute("title")).toBe(
      "user md\nhost maco\nagent claude-code\nsession 6f1c2e8a-41b7-4c3e-9d2a-5e8f0b7c9a2b",
    );

    // The goal stamp names its actor in the same form.
    expect(result.container.textContent).toContain("md pi claude-opus-4-5 …zgxbwh · ");

    // A comment's avatar is square when an agent wrote it, and says unknown with no author.
    const heads = [...result.container.querySelectorAll("[class*=commentHead]")];
    expect(heads.map((h) => h.textContent)).toEqual([
      "mdmd",
      "clmd@maco claude-code …7c9a2b",
      "··unknown",
    ]);
    const avatars = heads.map((h) => h.firstElementChild!.className);
    expect(avatars[0]).not.toContain("avatarAgent");
    expect(avatars[1]).toContain("avatarAgent");
  });

  it("names no holder on a plan whose claim dot comes from a claimed child", async () => {
    const child = thing({
      id: tid("t1"),
      title: "A claimed task",
      type: "task",
      frontier: "ready",
      claimed: true,
      claim: {
        claimed_by: { agent: "claude-code" },
        claimed_at: "2026-07-01T12:00:00.000Z",
        expires_at: "2026-07-01T12:30:00.000Z",
      },
    });
    const result = renderDetail({ forest: [{ thing: subject, children: [{ thing: child }] }] });
    await result.findByText("Land the redesigned dashboard");
    expect(result.getByLabelText("an agent holds a claim in here")).toBeTruthy();
    expect(result.container.textContent).not.toContain("claude-code/2.1.287");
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

describe("claimMeta", () => {
  const now = new Date("2026-07-01T12:04:30.000Z");
  const claim = {
    claimed_by: { agent: "claude-code" },
    claimed_at: "2026-07-01T12:00:00.000Z",
    expires_at: "2026-07-01T12:34:00.000Z",
  };

  it("names the holder and how long it has held the claim", () => {
    expect(metaText(claimMeta(0, claim, now))).toBe("claude-code · 4m");
    expect(metaText(claimMeta(0, claim, new Date("2026-07-01T14:00:00.000Z")))).toBe(
      "claude-code · 2h",
    );
  });

  it("names every part of the holder it has", () => {
    const holder = { user: "md", host: "maco", agent: "claude-code", session: "6f1c2e8a-9a2b" };
    expect(metaText(claimMeta(0, { ...claim, claimed_by: holder }, now))).toBe(
      "md@maco claude-code …a-9a2b · 4m",
    );
  });

  it("shows the age alone when the claim records no holder", () => {
    expect(metaText(claimMeta(0, { ...claim, claimed_by: undefined }, now))).toBe("4m");
    expect(metaText(claimMeta(0, { ...claim, claimed_by: {} }, now))).toBe("4m");
  });

  it("says when the claim was taken and when it expires", () => {
    expect(claimTitle(0, claim)).toMatch(/^claimed .+ · expires .+$/);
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
// `unmet` reads approved and `rejected` reads declared (packages/core/src/schema/views.ts).
describe("stampMeta", () => {
  const stamped = {
    state: "approved",
    verdict: "approved",
    stamp_actor: { user: "md" },
    stamped_at: "2026-07-01T00:00:00.000Z",
  } as NonNullable<Thing["goals"]>[number];

  it("names the actor and when, and leaves out a verdict the state already says", () => {
    expect(metaText(stampMeta(0, stamped))).toMatch(/^md · /);
    expect(metaText(stampMeta(0, stamped))).not.toContain("approved");
  });

  it("leads with a verdict the derived state hides", () => {
    expect(metaText(stampMeta(0, { ...stamped, verdict: "unmet" }))).toMatch(/^unmet · md · /);
  });

  it("carries whichever parts the stamp has", () => {
    expect(metaText(stampMeta(0, { ...stamped, stamp_actor: undefined }))).not.toContain("md");
    expect(metaText(stampMeta(0, { ...stamped, verdict: undefined, stamped_at: undefined }))).toBe(
      "md",
    );
    expect(
      metaText(stampMeta(0, { ...stamped, stamp_actor: { user: "md", agent: "pi" } })),
    ).toMatch(/^md pi · /);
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

describe("transitionColor", () => {
  it("is the status's token, falling back to a neutral colour for a status with none", () => {
    // tokens.css has no --status-active; the fallback colours its badge.
    expect(transitionColor("active")).toBe("var(--status-active, var(--fg-faint))");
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
    expect(nameForReasons(thing({})).get(tid("self"))).toBe("Self");
  });

  it("names a gating ancestor (an ancestor_unapproved reason's id) from ancestors", () => {
    // The gating ancestor can be several child_of hops up, so it is not in
    // thing.edges — ancestors is the only source that carries it.
    const t = thing({
      ancestors: [
        {
          id: tid("gp"),
          title: "Unshaped Plan",
          type: "plan",
          status: "open",
          summary: null,
          children: [{ id: tid("child"), title: "A Child", status: "open" }],
        },
      ],
    });
    const m = nameForReasons(t);
    expect(m.get(tid("gp"))).toBe("Unshaped Plan");
    // Only the ancestor itself is named, not its children.
    expect(m.get(tid("child"))).toBeUndefined();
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
    expect(nameForReasons(thing({}), forest).get(tid("blocker-of-parent"))).toBe(
      "Waiting on review",
    );
  });

  it("has no entry for an unknown id (caller falls back to the bare id)", () => {
    expect(nameForReasons(thing({})).get(tid("missing"))).toBeUndefined();
  });
});
