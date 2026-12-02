import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing";
import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import type { ListThing } from "#domain/Thing";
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
];

describe("matchPlans", () => {
  it("finds open plans by title words or id, most recently changed first", () => {
    assert.deepStrictEqual(
      matchPlans(things, "rebuild").map((plan) => plan.id),
      [5, 1, 12],
    );
    assert.deepStrictEqual(
      matchPlans(things, "T1").map((plan) => plan.id),
      [1, 12],
    );
  });
});

describe("MovePicker", () => {
  it.effect("scene: filters the plans, moves the highlight and says what the move would do", () =>
    Effect.gen(function* () {
      const input = HtmlLocator.role("combobox", { name: "Find a plan by title or id" });
      const s = yield* HtmlScene.make(MovePickerNoDeps, { project: "things", ids: [7, 8] });
      s.loaded("things", { things })
        .expectMount(ScrollHighlightIntoView({ highlight: 0 }))
        .expect(input)
        .toHaveAttribute("placeholder", "Move 2 notes under which plan?")
        .type(input, "rebuild")
        .expect(HtmlLocator.role("option", { name: /^T5 / }))
        .toHaveAttribute("aria-selected", "true")
        .keydown(input, "ArrowDown")
        .expectMount(ScrollHighlightIntoView({ highlight: 1 }))
        .expect(HtmlLocator.role("option", { name: /^T1 / }))
        .toHaveAttribute("aria-selected", "true")
        .keydown(input, "Enter")
        .expect(HtmlLocator.role("status"))
        .toHaveText("Moving comes with the write wiring. This would move 2 notes under T1.");
    }),
  );
});
