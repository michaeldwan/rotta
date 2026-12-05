import { HtmlCommand } from "@effect/ui/html";
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing";
import { Locator } from "@effect/ui/testing";
import { describe, it } from "@effect/vitest";
import { Effect } from "effect";
import type { ListThing } from "#domain/Api";
import type { ViewName } from "#domain/View";
import { Overlay, Shell, ShellAction, shellValue } from "#shell/Shell";
import { ListPaneNoDeps } from "./ListPane.ts";

const now = Date.parse("2026-12-02T12:00:00Z");
const hoursAgo = (n: number) => new Date(now - n * 3_600_000).toISOString();

const thing = (id: number, fields: Partial<ListThing> = {}): ListThing => ({
  id,
  title: `Thing ${id}`,
  type: "task",
  status: "open",
  frontier: "blocked",
  updated_at: hoursAgo(id),
  ...fields,
});

const claim = {
  claimed_at: hoursAgo(1),
  expires_at: hoursAgo(-1),
  claimed_by: { agent: "pi" },
};

// A small project: a plan to review, one with unapproved goals, one with
// none; a blocked plan with a reviewable plan, a claimed task and a ready
// task under it; and three inbox notes.
const things: ReadonlyArray<ListThing> = [
  thing(1, {
    type: "plan",
    title: "Ship the list",
    frontier: "reviewable",
    goals: { declared: 0, approved: 0, achieved: 2, unmet: 0 },
  }),
  thing(2, {
    type: "plan",
    title: "Approve me",
    frontier_reasons: [{ type: "goal_unapproved", thing_id: 1 }],
    goals: { declared: 1, approved: 0, achieved: 0, unmet: 0 },
  }),
  thing(3, {
    type: "plan",
    title: "Goalless",
    frontier_reasons: [{ type: "no_goals", thing_id: 3 }],
  }),
  thing(4, {
    type: "plan",
    title: "Big plan",
    frontier_reasons: [{ type: "open_child", thing_id: 5 }],
    goals: { declared: 0, approved: 1, achieved: 0, unmet: 0 },
  }),
  thing(5, { type: "plan", title: "Nested plan", frontier: "reviewable", parent_ids: [4] }),
  thing(6, { title: "Claimed task", frontier: "ready", claim, parent_ids: [4] }),
  thing(7, { title: "Ready task", frontier: "ready", parent_ids: [4] }),
  thing(8, { title: "Done task", status: "done", frontier: "done", parent_ids: [4] }),
  thing(9, { type: "note", title: "Idea note", frontier: "open", subtype: "idea" }),
  thing(10, { type: "note", title: "Bug note", frontier: "open", subtype: "bug" }),
  thing(11, { type: "note", title: "Plain note", frontier: "open" }),
];

const none = Overlay.cases.None.make({});

const scene = (
  view: ViewName,
  list: ReadonlyArray<ListThing> = things,
  thingId: number | null = null,
) =>
  HtmlScene.make(ListPaneNoDeps, { project: "things", view, overlay: none }).pipe(
    Effect.map((s) =>
      s.shared(Shell, shellValue({ view, thingId, now })).loaded("things", { things: list }),
    ),
  );

const row = (id: number) => Locator.attr("href", new RegExp(`/-/${id}(\\?|$)`));
const heading = (name: string | RegExp) => HtmlLocator.role("heading", { name });

describe("ListPane", () => {
  it.effect("Needs you: groups each plan by what to do, and counts exactly its rows", () =>
    Effect.gen(function* () {
      const s = yield* scene("needs-you");
      // The nested plan under T4 waits on a person too.
      s.expect(heading(/^Needs you\s*4$/))
        .toExist()
        .expect(Locator.className("r"))
        .toHaveCount(4)
        .expect(heading(/^Review and close 2/))
        .toExist()
        .expect(heading(/^Approve goals 1/))
        .toExist()
        .expect(heading(/^Give it goals 1/))
        .toExist()
        .expect(row(1))
        .toHaveText(/Needs review/)
        .expect(row(2))
        .toHaveText(/1 goal is not approved/)
        .expect(row(4))
        .toBeAbsent()
        .expect(HtmlLocator.role("link", { name: /3 notes in the inbox/ }))
        .toHaveAttribute("href", "/things?view=inbox");
    }),
  );

  it.effect(
    "Plans: a plan with a reviewable plan under it shows its own state and the inside cue, and expands in place",
    () =>
      Effect.gen(function* () {
        const s = yield* scene("plans");
        s.expect(heading(/^Plans\s*5$/))
          .toExist()
          .expect(row(4))
          .toHaveText(/Blocked/)
          .expect(row(4))
          .toHaveText(/1 inside needs review/)
          .expect(row(4))
          .toHaveText(/1 inside claimed/)
          .expect(row(4))
          .toHaveText(/1 inside ready/)
          .expect(row(7))
          .toBeAbsent()
          .click(HtmlLocator.role("button", { name: "Expand T4" }))
          .expect(row(7))
          .toExist()
          .expect(row(5))
          .toExist()
          .expect(HtmlLocator.role("link", { name: "1 closed · open it to see them" }))
          .toExist()
          .click(HtmlLocator.role("button", { name: "Collapse all" }))
          .expect(row(7))
          .toBeAbsent()
          .click(HtmlLocator.role("button", { name: "Expand all" }))
          .expect(row(6))
          .toExist();
      }),
  );

  it.effect("Plans: right and left expand and collapse the selected plan", () =>
    Effect.gen(function* () {
      const s = yield* scene("plans", things, 4);
      s.resolve(HtmlCommand.ScrollIntoView, { found: true })
        .fireDocument("keydown", { key: "ArrowRight" })
        .expect(row(7))
        .toExist()
        .fireDocument("keydown", { key: "ArrowLeft" })
        .expect(row(7))
        .toBeAbsent();
    }),
  );

  it.effect("Claimed and Ready: the claimed task is in Claimed, not Ready, with its holder", () =>
    Effect.gen(function* () {
      const claimed = yield* scene("claimed");
      claimed
        .expect(heading(/^Claimed\s*1$/))
        .toExist()
        .expect(row(6))
        .toHaveText(/pi/)
        .expect(row(6))
        .toHaveText(/in T4 Big plan/);
      const ready = yield* scene("ready");
      ready
        .expect(heading(/^Ready\s*1$/))
        .toExist()
        .expect(heading(/^Ready to build 1/))
        .toExist()
        .expect(row(7))
        .toHaveText(/task/)
        .expect(row(6))
        .toBeAbsent();
    }),
  );

  it.effect("Inbox: filters by subtype, and a ticked note brings up the batch bar", () =>
    Effect.gen(function* () {
      const s = yield* scene("inbox");
      s.expect(heading(/^Inbox\s*3$/))
        .toExist()
        .click(HtmlLocator.role("button", { name: "idea 1" }))
        .expect(row(10))
        .toBeAbsent()
        .expect(row(9))
        .toExist()
        .click(HtmlLocator.role("button", { name: "all 3" }))
        .expect(HtmlLocator.role("toolbar"))
        .toBeAbsent()
        .change(HtmlLocator.role("checkbox", { name: "Select T10" }), { checked: true })
        .change(HtmlLocator.role("checkbox", { name: "Select T11" }), { checked: true })
        .expect(HtmlLocator.role("toolbar"))
        .toHaveText(/2 selected/)
        .click(HtmlLocator.role("button", { name: "Move under a plan…" }))
        .sent(
          Shell,
          ShellAction.RequestedOpenMovePicker({
            things: [
              { id: 10, from: "open" },
              { id: 11, from: "open" },
            ],
            makeTask: false,
          }),
        )
        .click(HtmlLocator.role("button", { name: "Make tasks" }))
        .sent(
          Shell,
          ShellAction.RequestedOpenMovePicker({
            things: [
              { id: 10, from: "open" },
              { id: 11, from: "open" },
            ],
            makeTask: true,
          }),
        )
        .click(HtmlLocator.role("button", { name: "Clear" }))
        .expect(HtmlLocator.role("toolbar"))
        .toBeAbsent();
    }),
  );

  it.effect(
    "Inbox keys: space ticks the selected note, M moves the ticked notes, T makes them tasks under a plan",
    () =>
      Effect.gen(function* () {
        const s = yield* scene("inbox", things, 9);
        s.resolve(HtmlCommand.ScrollIntoView, { found: true })
          .fireDocument("keydown", { key: " " })
          .expect(HtmlLocator.role("checkbox", { name: "Select T9" }))
          .toBeChecked()
          .fireDocument("keydown", { key: "m" })
          .sent(
            Shell,
            ShellAction.RequestedOpenMovePicker({
              things: [{ id: 9, from: "open" }],
              makeTask: false,
            }),
          )
          .fireDocument("keydown", { key: "t" })
          .sent(
            Shell,
            ShellAction.RequestedOpenMovePicker({
              things: [{ id: 9, from: "open" }],
              makeTask: true,
            }),
          )
          .fireDocument("keydown", { key: "ArrowDown" })
          .sent(Shell, ShellAction.RequestedSelectThing({ id: 10 }));
      }),
  );

  it.effect(
    "Activity: puts live claims in Running now, nudges reviewable plans, and streams recent work",
    () =>
      Effect.gen(function* () {
        const s = yield* scene("activity");
        s.expect(heading(/^Activity\s*1$/))
          .toExist()
          .expect(HtmlLocator.role("link", { name: /2 plans ready to review/ }))
          .toHaveAttribute("href", "/things?view=needs-you")
          .expect(heading(/^Running now 1/))
          .toExist()
          .expect(row(6))
          .toHaveText(/pi/)
          .expect(heading(/^Today/))
          .toExist()
          .expect(row(8))
          .toHaveText(/in T4 Big plan/);
      }),
  );

  it.effect("Recent: things by last change, grouped by day, open and closed", () =>
    Effect.gen(function* () {
      const s = yield* scene("recent");
      s.expect(heading(/^Recent$/))
        .toExist()
        .expect(heading(/^Today/))
        .toExist()
        .expect(row(8))
        .toHaveText(/closed/)
        .expect(row(1))
        .toHaveText(/needs review/);
    }),
  );

  it.effect("empty states", () =>
    Effect.gen(function* () {
      const plain = [thing(1, { frontier: "ready" })];
      (yield* scene("activity", [])).expect(Locator.text("No activity yet")).toExist();
      (yield* scene("needs-you", plain)).expect(Locator.text("Nothing needs you")).toExist();
      (yield* scene("claimed", plain))
        .expect(Locator.text("1 thing is ready to hand off."))
        .toExist()
        .expect(HtmlLocator.role("link", { name: "See what’s ready" }))
        .toHaveAttribute("href", "/things?view=ready");
      (yield* scene("ready", [])).expect(Locator.text("Nothing is ready")).toExist();
      (yield* scene("plans", plain)).expect(Locator.text("No open plans")).toExist();
      (yield* scene("inbox", plain)).expect(Locator.text("The inbox is empty")).toExist();
      (yield* scene("recent", [])).expect(Locator.text("Nothing here")).toExist();
    }),
  );
});
