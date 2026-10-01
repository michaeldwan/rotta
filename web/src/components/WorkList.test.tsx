import { cleanup, fireEvent, render } from "@solidjs/testing-library";
import { createSignal } from "solid-js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WorkList } from "./WorkList";
import { buildRow, type WorkRow } from "../forest";
import type { Thing, TreeNode } from "../types";
import { tid } from "../fixtureIds";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function thing(over: Partial<Thing> & { id: number; title: string }): Thing {
  return {
    body: "",
    status: "open",
    type: "plan",
    created_at: "2026-07-01T00:00:00.000Z",
    updated_at: "2026-07-01T00:00:00.000Z",
    ...over,
  };
}

function row(t: Thing, children: TreeNode[] = []): WorkRow {
  return buildRow({ thing: t, children });
}

function renderList(
  rows: WorkRow[],
  over: { selID?: string; onSelect?: (id: number) => void } = {},
) {
  return render(() => (
    <WorkList
      rows={rows}
      selID={over.selID === undefined ? undefined : tid(over.selID)}
      clock={0}
      onSelect={over.onSelect ?? (() => undefined)}
    />
  ));
}

describe("WorkList", () => {
  it("renders a plan as a card with its subtype, title and marker, and no type word", () => {
    const result = renderList([
      row(
        thing({
          id: tid("p"),
          title: "Land the dashboard",
          type: "plan",
          subtype: "plan",
          frontier: "blocked",
        }),
        [
          {
            thing: thing({ id: tid("k"), title: "kid", type: "task", frontier: "ready" }),
            children: [],
          },
        ],
      ),
    ]);
    expect(result.getByText("Land the dashboard")).toBeTruthy();
    // The subtype chip is the only thing reading "plan" — the type word is gone,
    // and this row is the one that would have printed it twice.
    expect(result.getAllByText("plan").length).toBe(1);
    // The marker is composed, not the row's own frontier: the plan reads blocked,
    // its child is ready, so the row says there is work to pick up.
    expect(result.getByText("ready")).toBeTruthy();
    // One segment for the one live child. The strip has no caption — it says what
    // the counts used to say, in the same space the marker and the time need.
    expect(result.container.querySelectorAll("[class*=segment]").length).toBe(1);
  });

  it("draws one connector column per level of nesting", () => {
    // The row's own column elbows into it; an ancestor's column carries a stem only
    // while that ancestor has something below. Here the row is a last child (└)
    // under a parent that still has a sibling (│), so: one through column, one end.
    const child = buildRow({ thing: thing({ id: tid("c"), title: "A subplan" }), children: [] }, [
      true,
      false,
    ]);
    const result = renderList([child]);
    const guides = result.container.querySelectorAll("[class*=guide]");
    expect(guides.length).toBe(2);
    expect(guides[0].className).toMatch(/guideThrough/);
    expect(guides[1].className).toMatch(/guideEnd/);
  });

  it("gives a nested row the same card as a root", () => {
    // Depth is carried by the connectors, so a subplan is not a reduced row — it
    // shows its own state, subtype and last activity like anything else.
    const at = (nesting: boolean[]) =>
      renderList([
        buildRow(
          {
            thing: thing({
              id: tid("c"),
              title: "A subplan",
              subtype: "feature",
              frontier: "blocked",
            }),
            children: [
              {
                thing: thing({ id: tid("k"), title: "kid", type: "task", frontier: "ready" }),
                children: [],
              },
            ],
          },
          nesting,
        ),
      ]);

    const root = at([]);
    const rootCard = root.getByRole("button").textContent;
    cleanup();

    expect(at([false]).getByRole("button").textContent).toBe(rootCard);
  });

  it("renders a note with its staleness, subtype and age, and no marker", () => {
    const twentyOneDaysAgo = new Date(Date.now() - 21 * 86_400_000).toISOString();
    const result = renderList([
      row(
        thing({
          id: tid("n"),
          title: "An observation",
          type: "note",
          subtype: "idea",
          stale: true,
          updated_at: twentyOneDaysAgo,
        }),
      ),
    ]);
    expect(result.getByText("An observation")).toBeTruthy();
    expect(result.getByText("stale")).toBeTruthy();
    expect(result.getByText("idea")).toBeTruthy();
    expect(result.getByText("21d")).toBeTruthy();
    // A note is not work, so none of the state words apply to it.
    for (const word of ["ready", "blocked", "claimed", "reviewable"]) {
      expect(result.queryByText(word)).toBeNull();
    }
  });

  it("shows the claim dot only when the subtree holds a claim", () => {
    const claimed = renderList([
      row(thing({ id: tid("p"), title: "Claimed inside", frontier: "blocked" }), [
        {
          thing: thing({
            id: tid("k"),
            title: "kid",
            type: "task",
            frontier: "ready",
            claimed: true,
          }),
          children: [],
        },
      ]),
    ]);
    expect(claimed.getByTitle("an agent holds a claim in here")).toBeTruthy();
    cleanup();

    const quiet = renderList([
      row(thing({ id: tid("q"), title: "Nobody on it", frontier: "blocked" })),
    ]);
    expect(quiet.queryByTitle("an agent holds a claim in here")).toBeNull();
  });

  it("never renders a compound marker", () => {
    const result = renderList([
      row(thing({ id: tid("p"), title: "Plan", frontier: "reviewable" }), [
        {
          thing: thing({
            id: tid("k"),
            title: "kid",
            type: "task",
            frontier: "ready",
            claimed: true,
          }),
          children: [],
        },
      ]),
    ]);
    // One word, whatever the subtree holds beneath it.
    expect(result.getByText("reviewable").textContent?.trim()).toBe("reviewable");
  });

  it("advances the relative time when the redraw tick bumps", () => {
    // The reactivity guard that bites: PlanCard reads props.clock only to re-run the
    // time label. Destructure the prop and it stops tracking — the row keeps
    // rendering, the timestamp just silently freezes. Nothing else would catch that.
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-01T12:00:00.000Z"));
    const [clock, setClock] = createSignal(0);
    const r = row(thing({ id: tid("a"), title: "Plan", updated_at: "2026-07-01T11:00:00.000Z" }));
    const result = render(() => (
      <WorkList rows={[r]} selID={undefined} clock={clock()} onSelect={() => undefined} />
    ));
    expect(result.getByText("1h")).toBeTruthy();

    vi.setSystemTime(new Date("2026-07-01T14:00:00.000Z"));
    setClock(1);
    expect(result.getByText("3h")).toBeTruthy();
  });

  it("scrolls the selected row into view, and not on a plain data change", () => {
    const scrollIntoView = vi.spyOn(Element.prototype, "scrollIntoView");
    const [rows, setRows] = createSignal<WorkRow[]>([
      row(thing({ id: tid("a"), title: "First" })),
      row(thing({ id: tid("b"), title: "Second" })),
    ]);
    render(() => <WorkList rows={rows()} selID={tid("b")} clock={0} onSelect={() => undefined} />);
    expect(scrollIntoView).toHaveBeenCalledWith({ block: "nearest" });

    // A background poll reloads the forest without moving the selection; yanking the
    // scroll there would fight whoever is reading further down the list.
    scrollIntoView.mockClear();
    setRows([
      row(thing({ id: tid("a"), title: "First" })),
      row(thing({ id: tid("b"), title: "Second, edited" })),
    ]);
    expect(scrollIntoView).not.toHaveBeenCalled();
  });

  it("scrolls a deep-linked selection into view once the rows arrive", () => {
    // A pasted /<owner>/<project>/<id> link paints before the forest fetch resolves, so
    // there is no row to find — and props.selID never changes again, so an effect
    // tracking only the id would never look a second time and the row would sit
    // off-screen in the scroll pane.
    const scrollIntoView = vi.spyOn(Element.prototype, "scrollIntoView");
    const [rows, setRows] = createSignal<WorkRow[]>([]);
    render(() => <WorkList rows={rows()} selID={tid("b")} clock={0} onSelect={() => undefined} />);
    expect(scrollIntoView).not.toHaveBeenCalled();

    setRows([
      row(thing({ id: tid("a"), title: "First" })),
      row(thing({ id: tid("b"), title: "Second" })),
    ]);
    expect(scrollIntoView).toHaveBeenCalledWith({ block: "nearest" });
  });

  it("moves the focus ring with the selection, but only from inside the list", () => {
    // Clicking a row leaves the browser's focus on it. Without this the arrow keys
    // move the selection away and the clicked row keeps a focus ring several rows
    // behind the cursor — two rows looking current at once.
    const [selID, setSelID] = createSignal("a");
    const rows = [
      row(thing({ id: tid("a"), title: "First" })),
      row(thing({ id: tid("b"), title: "Second" })),
    ];
    const result = render(() => (
      <WorkList rows={rows} selID={tid(selID())} clock={0} onSelect={() => undefined} />
    ));
    const [first, second] = result.getAllByRole("button");

    first.focus();
    setSelID("b");
    expect(document.activeElement).toBe(second);

    // Focus outside the list stays put: a palette jump or a graph click changes the
    // selection without the list ever being the thing you were typing in.
    const outside = document.createElement("input");
    document.body.append(outside);
    outside.focus();
    setSelID("a");
    expect(document.activeElement).toBe(outside);
    outside.remove();
  });

  it("goes to the last row for an id that has more than one", () => {
    // child_of allows more than one parent, so a plan under two live plans gets a
    // row beneath each. resolveRowIndex puts the cursor on the last of them, and the
    // scroll and the focus ring have to land on the same row the cursor is on.
    const scrollIntoView = vi.spyOn(Element.prototype, "scrollIntoView");
    const dup = () => row(thing({ id: tid("p"), title: "Two parents" }));
    const result = renderList(
      [
        row(thing({ id: tid("a"), title: "A" })),
        dup(),
        row(thing({ id: tid("b"), title: "B" })),
        dup(),
      ],
      {
        selID: "p",
      },
    );
    const rows = result.getAllByRole("button");
    expect(scrollIntoView.mock.instances[0]).toBe(rows[3]);
  });

  it("heads each run with the kind of thing in it", () => {
    const result = renderList([
      row(thing({ id: tid("p"), title: "A plan", type: "plan" })),
      row(thing({ id: tid("n"), title: "A note", type: "note" })),
      row(thing({ id: tid("m"), title: "Another note", type: "note" })),
    ]);
    expect(result.getAllByText(/^(Plans|Notes)$/).map((el) => el.textContent)).toEqual([
      "Plans",
      "Notes",
    ]);
  });

  it("heads a list of one kind once, and never over an empty list", () => {
    const notesOnly = renderList([row(thing({ id: tid("n"), title: "A note", type: "note" }))]);
    expect(notesOnly.getAllByText(/^(Plans|Notes)$/).map((el) => el.textContent)).toEqual([
      "Notes",
    ]);
    cleanup();

    expect(renderList([]).queryByText(/^(Plans|Notes)$/)).toBeNull();
  });

  it("shows whichever parts of a note's meta line exist", () => {
    const subtypeOnly = renderList([
      row(thing({ id: tid("n"), title: "Just a kind", type: "note", subtype: "idea" })),
    ]);
    expect(subtypeOnly.getByText("idea")).toBeTruthy();
    expect(subtypeOnly.queryByText("stale")).toBeNull();
    cleanup();

    // The clock is pinned because the age is asserted literally: a relative label
    // read off the real clock passes today and fails whenever the suite next runs.
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-30T12:00:00.000Z"));
    const staleOnly = renderList([
      row(
        thing({
          id: tid("m"),
          title: "Just old",
          type: "note",
          stale: true,
          updated_at: "2026-07-09T12:00:00.000Z",
        }),
      ),
    ]);
    expect(staleOnly.getByText("stale")).toBeTruthy();
    // The age is always there — it is what the staleness flag is silent about.
    expect(staleOnly.getByText("21d")).toBeTruthy();
  });

  it("keeps rendering as the rows change", () => {
    // The reactivity guard: a list that read its rows once would keep showing the
    // first poll's work forever, and nothing would error.
    const [rows, setRows] = createSignal<WorkRow[]>([
      row(thing({ id: tid("a"), title: "First plan" })),
    ]);
    const result = render(() => (
      <WorkList rows={rows()} selID={undefined} clock={0} onSelect={() => undefined} />
    ));
    expect(result.getByText("First plan")).toBeTruthy();
    setRows([row(thing({ id: tid("b"), title: "Second plan", frontier: "ready" }))]);
    expect(result.getByText("Second plan")).toBeTruthy();
    expect(result.queryByText("First plan")).toBeNull();
  });

  it("selects a row on click and marks the selected one", () => {
    const onSelect = vi.fn();
    const result = renderList([row(thing({ id: tid("a"), title: "Pick me" }))], {
      selID: "a",
      onSelect,
    });
    const button = result.getByRole("button");
    expect(button.getAttribute("aria-current")).toBe("true");
    fireEvent.click(button);
    expect(onSelect).toHaveBeenCalledWith(tid("a"));
  });

  it("says so when nothing is live", () => {
    expect(renderList([]).getByText("nothing live here")).toBeTruthy();
  });
});
