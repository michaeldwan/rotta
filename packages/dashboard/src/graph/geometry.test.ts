import { assert, describe, it } from "@effect/vitest";
import {
  curveBetween,
  minZoom,
  openingView,
  openingZoom,
  roundedPath,
  zoomAt,
} from "./geometry.ts";

const size = { width: 1000, height: 600 };

describe("openingView", () => {
  it("fits a graph that stays readable, centred", () => {
    const view = openingView(size, { width: 800, height: 400 }, undefined);
    assert.strictEqual(view.k, Math.min(1.1, 952 / 800, 552 / 400));
    assert.strictEqual(view.x, (1000 - 800 * view.k) / 2);
  });

  it("opens a graph too big to read at a readable zoom on the thing the person came from", () => {
    const graph = { width: 6000, height: 3000 };
    const on = { x: 3000, y: 1500, width: 224, height: 74 };
    const view = openingView(size, graph, on);
    assert.strictEqual(view.k, openingZoom);
    // The thing's centre lands in the viewport's centre.
    assert.closeTo(view.x + (on.x + on.width / 2) * view.k, 500, 1e-9);
    assert.closeTo(view.y + (on.y + on.height / 2) * view.k, 300, 1e-9);
    // Without one, it opens at the top left.
    const corner = openingView(size, graph, undefined);
    assert.deepStrictEqual([corner.x, corner.y], [24, 24]);
  });

  it("fits whatever the size when asked to, down to the smallest zoom", () => {
    const view = openingView(size, { width: 60000, height: 3000 }, undefined, true);
    assert.strictEqual(view.k, minZoom);
  });
});

describe("zoomAt", () => {
  it("keeps the point under the pointer where it is", () => {
    const before = { x: 40, y: -20, k: 0.8 };
    const after = zoomAt(before, 300, 200, 1.5);
    const world = { x: (300 - before.x) / before.k, y: (200 - before.y) / before.k };
    assert.closeTo(after.x + world.x * after.k, 300, 1e-9);
    assert.closeTo(after.y + world.y * after.k, 200, 1e-9);
    assert.strictEqual(zoomAt(before, 0, 0, 100).k, 2);
  });
});

describe("paths", () => {
  it("rounds a route's corners and curves between boxes side to side", () => {
    assert.strictEqual(
      roundedPath([
        { x: 0, y: 0 },
        { x: 10, y: 0 },
      ]),
      "M0,0 L10,0",
    );
    assert.match(
      roundedPath([
        { x: 0, y: 0 },
        { x: 20, y: 0 },
        { x: 20, y: 20 },
      ]),
      /^M0,0 L13,0 Q20,0 20,7 L20,20$/,
    );
    const across = curveBetween(
      { x: 0, y: 0, width: 100, height: 40 },
      { x: 200, y: 100, width: 100, height: 40 },
    );
    assert.match(across, /^M100,20 C/);
  });
});
