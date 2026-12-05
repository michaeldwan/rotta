import { HtmlCommand } from "@effect/ui/html";
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing";
import { Locator } from "@effect/ui/testing";
import { describe, it } from "@effect/vitest";
import { Effect } from "effect";
import type { ListThing, Thing } from "#domain/Api";
import { doneToast, infoToast, WriteRequest } from "#domain/Write";
import { SendWrite } from "#queries/SendWrite";
import { Overlay, Shell, ShellAction, shellValue } from "#shell/Shell";
import type { Goal } from "@rotta/core/dashboard/schema";
import { at, detail, row } from "./fixtures.ts";
import { CopyText, ThingArticle, ThingArticleMessage, ThingPageNoDeps } from "./ThingPage.ts";

const props = (thingId: number) => ({
  project: "things",
  thingId,
  overlay: Overlay.cases.None.make({}),
});

const goal = (id: number, fields: Partial<Goal> = {}): Goal => ({
  id,
  thing_id: 1,
  outcome: `Outcome ${id}`,
  verification: `Check ${id}`,
  position: id,
  created_at: at,
  state: "approved",
  ...fields,
});

const bar = HtmlLocator.role("region", { name: "What to do" });

const released = {
  things: [{ id: 2, title: "Thing 2", type: "task" as const, status: "open" as const }],
  movedNotes: [],
  cascaded: [],
  skipped: 0,
};

/** A Scene of the page for `thing`, with the list holding `things`. */
const page = (thing: Thing, things: ReadonlyArray<ListThing>) =>
  Effect.map(HtmlScene.make(ThingArticle, props(thing.id)), (s) =>
    s
      .shared(Shell, shellValue({ thingId: thing.id }))
      .loaded("detail", thing)
      .loaded("things", { things }),
  );

describe("ThingPage", () => {
  it.effect("scene: an empty pane says how to open something when there are no open plans", () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(ThingPageNoDeps, {
        project: "things",
        thingId: null,
        overlay: Overlay.cases.None.make({}),
      });
      s.shared(Shell, shellValue())
        .loaded("things", { things: [] })
        .expect(Locator.text("Pick something from the list"))
        .toExist();
    }),
  );

  it.effect("scene: an empty pane shows Active plans pulse cards when open plans exist", () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(ThingPageNoDeps, {
        project: "things",
        thingId: null,
        overlay: Overlay.cases.None.make({}),
      });
      s.shared(Shell, shellValue())
        .loaded("things", {
          things: [
            row(1, { type: "plan", title: "Live rollout", frontier: "blocked" }),
            row(2, {
              title: "Build worker",
              parent_ids: [1],
              claim: {
                claimed_at: at,
                expires_at: "2026-12-03T12:00:00Z",
                claimed_by: { agent: "claude-code" },
              },
            }),
          ],
        })
        .expect(Locator.text("Active plans in things"))
        .toExist()
        .expect(HtmlLocator.role("link", { name: /Live rollout/ }))
        .toHaveAttribute("href", "/things/-/1");
    }),
  );

  it.effect("scene: a reviewable plan counts its goals and work, and asks before closing", () =>
    Effect.gen(function* () {
      const thing = detail(1, {
        frontier: "reviewable",
        goals: [goal(1, { state: "achieved", verdict: "achieved", description: "Done" })],
      });
      const s = yield* page(thing, [
        row(1, { type: "plan", frontier: "reviewable" }),
        row(2, { parent_ids: [1], status: "done", frontier: "done" }),
        row(3, { parent_ids: [1], type: "note", frontier: "open" }),
      ]);
      s.expect(bar)
        .toHaveText(/Needs review.*1 of 1 goals achieved, 1 of 1 tasks done.*1 note filed/)
        .click(HtmlLocator.role("button", { name: "Close plan…" }))
        .expect(bar)
        .toHaveText(/Close T1 as done\?.*Its 1 open note moves to the inbox\./)
        .click(HtmlLocator.role("button", { name: "Keep open" }))
        .expect(bar)
        .toHaveText(/Needs review/)
        .fireDocument("keydown", { key: "e" })
        .expect(HtmlLocator.role("button", { name: "Close plan" }))
        .toExist();
    }),
  );

  it.effect("scene: a plan with goals to approve states every reason, with links", () =>
    Effect.gen(function* () {
      const thing = detail(1, {
        frontier: "blocked",
        frontier_reasons: [
          { type: "open_child", thing_id: 4 },
          { type: "goal_unapproved", thing_id: 1 },
        ],
        goals: [goal(1, { state: "declared" })],
      });
      const s = yield* page(thing, [
        row(1, { type: "plan", frontier: "blocked" }),
        row(4, { parent_ids: [1] }),
      ]);
      s.expect(bar)
        .toHaveText(/1 goal to approve.*1 goal is not approved; T4 under it is open\./)
        .expect(Locator.inside(bar, HtmlLocator.role("link", { name: "T4" })))
        .toHaveAttribute("href", "/things/-/4")
        .click(Locator.inside(bar, HtmlLocator.role("link", { name: "T4" })))
        .sent(Shell, ShellAction.RequestedOpenThing({ id: 4 }))
        .expect(HtmlLocator.role("button", { name: "Approve it" }))
        .toExist()
        .expect(HtmlLocator.role("button", { name: "Goal 1 actions" }))
        .toExist();
    }),
  );

  it.effect("scene: a plan with no goals offers the plan command to copy", () =>
    Effect.gen(function* () {
      const thing = detail(1, {
        frontier: "blocked",
        frontier_reasons: [{ type: "no_goals", thing_id: 1 }],
      });
      const s = yield* page(thing, [row(1, { type: "plan", frontier: "blocked" })]);
      s.expect(bar)
        .toHaveText(/No goals yet.*\/rotta:plan T1/)
        .click(HtmlLocator.role("button", { name: "Copy /rotta:plan T1" }))
        .expectExact(CopyText)
        .resolve(CopyText, ThingArticleMessage.SucceededCopyText({ what: "/rotta:plan T1" }))
        .sent(Shell, ShellAction.RequestedToast({ toast: infoToast("Copied /rotta:plan T1") }));
    }),
  );

  it.effect(
    "scene: a ready task offers the execute command, and a built plan says its goals are left",
    () =>
      Effect.gen(function* () {
        const task = detail(2, { type: "task" });
        const s = yield* page(task, [row(2)]);
        s.expect(bar).toHaveText(/Ready.*Nothing blocks it.*\/rotta:execute T2/);
        const plan = detail(1, { goals: [goal(1)] });
        const built = yield* page(plan, [
          row(1, { type: "plan" }),
          row(2, { parent_ids: [1], status: "done", frontier: "done" }),
        ]);
        built.expect(bar).toHaveText(/Built, goals not checked.*1 goal still needs its check run/);
      }),
  );

  it.effect("scene: a claimed thing says who holds it, and offers Release claim", () =>
    Effect.gen(function* () {
      const claim = {
        claimed_at: "2026-12-02T11:48:00Z",
        expires_at: "2026-12-02T12:18:00Z",
        claimed_by: { agent: "claude-code", model: "claude-opus-5-5", host: "maco" },
      };
      const s = yield* page(detail(2, { type: "task", claim, claimed: true }), [row(2, { claim })]);
      s.expect(bar)
        .toHaveText(/Claimed by claude-code.*claude-opus-5-5 on maco, for 12m/)
        .click(HtmlLocator.role("button", { name: "Release claim" }))
        .expectExact(SendWrite)
        .resolve(SendWrite, released)
        .sent(
          Shell,
          ShellAction.RequestedToast({
            toast: doneToast(WriteRequest.cases.Release.make({ id: 2 }), released, null),
          }),
        );
    }),
  );

  it.effect("scene: a note in the inbox offers triage, and Move opens the picker", () =>
    Effect.gen(function* () {
      const s = yield* page(detail(5, { type: "note", frontier: "open" }), [
        row(5, { type: "note", frontier: "open" }),
      ]);
      s.expect(bar)
        .toHaveText(/In the inbox/)
        .expect(HtmlLocator.role("button", { name: "Make it a task" }))
        .toExist()
        .expect(HtmlLocator.role("button", { name: "Cancel" }))
        .toExist()
        .click(HtmlLocator.role("button", { name: "Move under a plan…" }))
        .sent(
          Shell,
          ShellAction.RequestedOpenMovePicker({
            things: [{ id: 5, from: "open" }],
            makeTask: false,
          }),
        )
        // A task needs a parent, so a note in the inbox chooses one in the picker.
        .click(HtmlLocator.role("button", { name: "Make it a task" }))
        .sent(
          Shell,
          ShellAction.RequestedOpenMovePicker({
            things: [{ id: 5, from: "open" }],
            makeTask: true,
          }),
        );
    }),
  );

  it.effect("scene: a blocked task says why, and a closed thing offers Reopen", () =>
    Effect.gen(function* () {
      const blocked = detail(2, {
        type: "task",
        frontier: "blocked",
        frontier_reasons: [{ type: "open_blocker", thing_id: 3 }],
      });
      const s = yield* page(blocked, [row(2, { frontier: "blocked" }), row(3)]);
      s.expect(bar).toHaveText(/Blocked.*T3 must finish first\./);
      const closed = yield* page(detail(2, { type: "task", status: "done", frontier: "done" }), [
        row(2, { status: "done", frontier: "done" }),
      ]);
      closed
        .expect(bar)
        .toHaveText(/Done.*Last changed/)
        .expect(HtmlLocator.role("button", { name: "Reopen" }))
        .toExist();
    }),
  );

  it.effect("scene: a long result is clamped until asked for, with its recorder", () =>
    Effect.gen(function* () {
      const long = `Checked it. ${"The suite passed on every run. ".repeat(20)}`;
      const thing = detail(1, {
        frontier: "reviewable",
        goals: [
          goal(1, {
            state: "achieved",
            verdict: "achieved",
            description: long,
            stamp_actor: { agent: "pi", model: "gpt-6" },
            stamped_at: "2026-12-02T10:00:00Z",
          }),
        ],
      });
      const s = yield* page(thing, [row(1, { type: "plan", frontier: "reviewable" })]);
      const more = HtmlLocator.role("button", { name: "Read the whole result" });
      s.expect(Locator.className("evh"))
        .toHaveText(/Result recorded by\s*P\s*pi gpt-6 · 2h/)
        .expect(Locator.and(Locator.className("evt"), Locator.className("clamp")))
        .toExist()
        .expect(HtmlLocator.role("button", { name: /The check/ }))
        .toHaveAttribute("aria-expanded", "false")
        .click(more)
        .expect(HtmlLocator.role("button", { name: "Show less" }))
        .toHaveAttribute("aria-expanded", "true")
        .expect(Locator.and(Locator.className("evt"), Locator.className("clamp")))
        .toBeAbsent();
    }),
  );

  it.effect(
    "scene: the outline lists work in dependency order, folds closed things, and filters",
    () =>
      Effect.gen(function* () {
        const s = yield* page(detail(1, { frontier: "blocked" }), [
          row(1, { type: "plan", frontier: "blocked" }),
          row(2, { parent_ids: [1], title: "Second", edges: { incoming: { blocks: [3] } } }),
          row(3, { parent_ids: [1], title: "First", edges: { outgoing: { blocks: [2] } } }),
          row(4, { parent_ids: [1], title: "Old work", status: "done", frontier: "done" }),
          row(5, { parent_ids: [1], type: "plan", title: "Inner plan" }),
          row(6, { parent_ids: [5], title: "Deep work" }),
        ]);
        const work = HtmlLocator.role("region", { name: "Work" });
        const outline = Locator.inside(work, Locator.className("olbody"));
        const search = HtmlLocator.role("searchbox", { name: "Find under this" });
        s.expect(outline)
          .toHaveText(/First.*Inner plan.*Second.*1 closed$/)
          .click(HtmlLocator.role("button", { name: /1 closed/ }))
          .expect(outline)
          .toHaveText(/Second.*1 closed.*Old work.*done/)
          .click(HtmlLocator.role("button", { name: "Expand T5" }))
          .expect(outline)
          .toHaveText(/First.*Inner plan.*Deep work.*Second/)
          .type(search, "deep")
          .expect(Locator.inside(work, HtmlLocator.role("status")))
          .toHaveText("1 match, open first")
          .expect(Locator.inside(outline, Locator.className("path")))
          .toHaveText(/^in T5 Inner plan$/)
          .expect(Locator.inside(outline, Locator.tag("mark")))
          .toHaveText("Deep")
          .keydown(search, "Escape")
          .expect(outline)
          .toHaveText(/First.*Inner plan.*Deep work.*Second/);
      }),
  );

  it.effect("scene: a thing with no links and nothing under it has neither section", () =>
    Effect.gen(function* () {
      const s = yield* page(detail(2, { type: "task", body: "See T3 and <id>." }), [
        row(2),
        row(3),
      ]);
      s.expect(HtmlLocator.role("region", { name: "Links" }))
        .toBeAbsent()
        .expect(HtmlLocator.role("region", { name: "Work" }))
        .toBeAbsent()
        .expect(HtmlLocator.role("button", { name: /Open in graph/ }))
        .toBeAbsent()
        .expect(Locator.text("See T3 and <id>."))
        .toExist()
        .expect(HtmlLocator.role("link", { name: "T3" }))
        .toHaveAttribute("href", "/things/-/3")
        .fireDocument("keydown", { key: "r" })
        .expectExact(HtmlCommand.Focus)
        .resolve(HtmlCommand.Focus, { found: true });
    }),
  );

  it.effect("scene: a thing with links and nothing under it opens the graph from Links", () =>
    Effect.gen(function* () {
      const s = yield* page(detail(2, { type: "task" }), [
        row(2, { edges: { outgoing: { relates_to: [3] } } }),
        row(3, { title: "Neighbour" }),
      ]);
      s.expect(HtmlLocator.role("region", { name: "Links" }))
        .toHaveText(/Links1.*Related.*Neighbour/)
        .click(HtmlLocator.role("button", { name: /Open in graph/ }))
        .sent(Shell, ShellAction.RequestedOpenGraph({ id: 2 }));
    }),
  );
});
