import { Story } from "@effect/ui/testing";
import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import type { ListThing } from "#domain/Api";
import { Overlay, Shell, ShellAction, shellValue } from "#shell/Shell";
import { GraphViewMessage as M, GraphViewNoDeps } from "./GraphView.ts";

const at = "2026-12-01T12:00:00Z";
const thing = (id: number, fields: Partial<ListThing> = {}): ListThing => ({
  id,
  title: `Thing ${id}`,
  type: "task",
  status: "open",
  frontier: "blocked",
  updated_at: at,
  ...fields,
});
const things = {
  things: [
    thing(1, { type: "plan" }),
    thing(2, { parent_ids: [1] }),
    thing(3, { type: "plan", parent_ids: [1] }),
    thing(4, { parent_ids: [3] }),
  ],
};
const overlay = Overlay.cases.Graph.make({ id: 2 });
const props = { project: "things", id: 2, overlay };
const layout = {
  sig: "x",
  width: 4000,
  height: 2000,
  rects: { "2": { x: 2000, y: 1000, width: 224, height: 74 } },
  routes: {},
};

describe("GraphView", () => {
  it.effect("story: Escape closes the summary first, then the graph", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(GraphViewNoDeps, props);
      s.shared(Shell, shellValue({ overlay })).loaded("things", things);
      s.send(M.ClickedNode({ id: 2 }));
      assert.strictEqual(s.model.picked, 2);
      s.send(M.PressedKey({ key: "dismiss" }));
      assert.strictEqual(s.model.picked, null);
      s.send(M.PressedKey({ key: "dismiss" })).sent(Shell, ShellAction.RequestedCloseOverlay());
    }),
  );

  it.effect("story: refocuses through the shell, and opens a thing", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(GraphViewNoDeps, props);
      s.shared(Shell, shellValue({ overlay })).loaded("things", things);
      s.send(M.ClickedCrumb({ id: null })).sent(
        Shell,
        ShellAction.RequestedOpenGraph({ id: null }),
      );
      s.send(M.ClickedGraphFromHere({ id: 3 })).sent(
        Shell,
        ShellAction.RequestedOpenGraph({ id: 3 }),
      );
      s.send(M.OpenedNode({ id: 4 })).sent(Shell, ShellAction.RequestedOpenThing({ id: 4 }));
    }),
  );

  it.effect("story: collapses an expanded plan and expands it again", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(GraphViewNoDeps, props);
      s.shared(Shell, shellValue({ overlay })).loaded("things", things);
      // Opened from 2, the graph is drawn around 1, where the open plan 3 is a box.
      s.send(M.ClickedExpand({ id: 3 }));
      assert.deepStrictEqual(s.model.expanded, { "3": false });
      s.send(M.ClickedExpand({ id: 3 }));
      assert.deepStrictEqual(s.model.expanded, { "3": true });
    }),
  );

  it.effect("story: opens on the thing it came from at a readable zoom, then pans and zooms", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(GraphViewNoDeps, props);
      s.shared(Shell, shellValue({ overlay })).loaded("things", things);
      // Nothing to zoom before there is a layout and a size.
      s.send(M.ClickedZoomIn());
      assert.strictEqual(s.model.view, null);
      s.send(M.CompletedLayout({ layout }));
      s.send(M.ResizedViewport({ width: 1000, height: 600 }));
      s.send(M.PannedViewport({ dx: 10, dy: 0 }));
      const view = s.model.view;
      assert.strictEqual(view?.k, 0.8);
      // T2's centre was in the viewport's centre before the pan.
      assert.closeTo((view?.x ?? 0) - 10 + 2112 * 0.8, 500, 1e-9);
      s.send(M.PressedKey({ key: "fit" }));
      assert.strictEqual(s.model.view?.k, 0.238);
    }),
  );
});
