import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing";
import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import type { ListThing } from "#domain/Thing";
import { doneToast, WriteRequest } from "#domain/Write";
import { SendWrite } from "#queries/SendWrite";
import { Shell, ShellAction } from "#shell/Shell";
import { matchPlans, MovePickerNoDeps } from "./MovePicker.ts";
import { ScrollHighlightIntoView } from "./Palette.ts";

const thing = (id: number, fields: Partial<ListThing>): ListThing => ({
  id,
  title: `Thing ${id}`,
  type: "plan",
  status: "open",
  frontier: "blocked",
  updated_at: "2026-12-01T12:00:00Z",
  ...fields,
});

const things = [
  thing(1, { title: "Rebuild the dashboard", updated_at: "2026-12-02T12:00:00Z" }),
  thing(2, { title: "Ship the CLI" }),
  thing(3, { title: "Rebuild the graph", status: "done", frontier: "done" }),
  thing(4, { title: "A task", type: "task", parent_ids: [1] }),
  thing(5, { title: "Rebuild the docs", updated_at: "2026-12-03T12:00:00Z" }),
  thing(12, { title: "Rebuild nothing" }),
  thing(7, { title: "A note", type: "note", frontier: "open" }),
  thing(8, { title: "Another note", type: "note", frontier: "open" }),
];

const seen = [
  { id: 7, from: "open" as const },
  { id: 8, from: "open" as const },
];
const request = WriteRequest.cases.Move.make({ things: seen, parent: 1 });
const moved = {
  things: [
    { id: 7, title: "A note", type: "note" as const, status: "open" as const },
    { id: 8, title: "Another note", type: "note" as const, status: "open" as const },
  ],
  movedNotes: [],
  cascaded: [],
  skipped: 0,
};

describe("matchPlans", () => {
  it("finds open plans by title words or id, most recently changed first", () => {
    assert.deepStrictEqual(
      matchPlans(things, "rebuild").map((plan) => plan.id),
      [5, 1, 12],
    );
    assert.deepStrictEqual(
      matchPlans(things, "R1").map((plan) => plan.id),
      [1, 12],
    );
    assert.deepStrictEqual(
      matchPlans(things, "r1").map((plan) => plan.id),
      [1, 12],
    );
    assert.deepStrictEqual(
      matchPlans(things, "1").map((plan) => plan.id),
      [1, 12],
    );
    assert.deepStrictEqual(matchPlans(things, "T1"), []);
  });
});

describe("MovePicker", () => {
  it.effect(
    "scene: filters the plans, moves the highlight and moves the notes under the one chosen",
    () =>
      Effect.gen(function* () {
        const input = HtmlLocator.role("combobox", { name: "Find a plan by title or id" });
        const s = yield* HtmlScene.make(MovePickerNoDeps, {
          project: "things",
          things: seen,
          makeTask: false,
        });
        s.loaded("things", { things })
          .expectMount(ScrollHighlightIntoView({ highlight: 0 }))
          .expect(input)
          .toHaveAttribute("placeholder", "Move 2 notes under which plan?")
          .type(input, "rebuild")
          .expect(HtmlLocator.role("option", { name: /^R5 / }))
          .toHaveAttribute("aria-selected", "true")
          .keydown(input, "ArrowDown")
          .expectMount(ScrollHighlightIntoView({ highlight: 1 }))
          .expect(HtmlLocator.role("option", { name: /^R1 / }))
          .toHaveAttribute("aria-selected", "true")
          .keydown(input, "Enter")
          .expect(HtmlLocator.role("status"))
          .toHaveText("Moving under R1…")
          .expectExact(SendWrite)
          .resolve(SendWrite, moved)
          .sent(
            Shell,
            ShellAction.RequestedToast({
              toast: doneToast(request, moved, {
                write: WriteRequest.cases.Move.make({ things: seen, parent: null }),
                after: "",
              }),
            }),
          )
          .sent(Shell, ShellAction.RequestedCloseOverlay());
      }),
  );

  it.effect(
    "scene: sends every note it was opened with, as the page saw them, even one the list no longer has",
    () =>
      Effect.gen(function* () {
        const input = HtmlLocator.role("combobox", { name: "Find a plan by title or id" });
        const s = yield* HtmlScene.make(MovePickerNoDeps, {
          project: "things",
          things: seen,
          makeTask: false,
        });
        // Another client deleted R8 while the picker was open.
        s.loaded("things", { things: things.filter(({ id }) => id !== 8) })
          .expectMount(ScrollHighlightIntoView({ highlight: 0 }))
          .type(input, "R1")
          .keydown(input, "Enter")
          .expectExact(SendWrite);
        assert.deepStrictEqual(s.pending[0]!.command.args, { project: "things", request });
        s.resolve(SendWrite, moved)
          .sent(
            Shell,
            // With R8 not in the list, its parent isn't known, so there's no Undo.
            ShellAction.RequestedToast({ toast: doneToast(request, moved, null) }),
          )
          .sent(Shell, ShellAction.RequestedCloseOverlay());
      }),
  );
});
