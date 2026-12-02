import { assert, describe, it } from "@effect/vitest";
import { Overlay, ShellAction } from "#shell/Shell";
import { keysByGroup } from "#shell/keymap";
import { declareKeys } from "#shell/keys";
import { helpRows, keyAction, keyActs } from "./Overlays.ts";
import { OverlayKeys, viewOfKey } from "./keys.ts";

const none = Overlay.cases.None.make({});
const palette = Overlay.cases.Palette.make({});
const capture = Overlay.cases.Capture.make({ parent: null });
const help = Overlay.cases.Help.make({});
const graph = Overlay.cases.Graph.make({ id: 3 });

describe("the global keys", () => {
  it("act over the page; the palette's also closes the palette and replaces help", () => {
    assert.isTrue(keyActs("capture", "things", none));
    assert.isFalse(keyActs("capture", "things", palette));
    assert.isTrue(keyActs("palette", "things", palette));
    assert.isTrue(keyActs("palette", "things", help));
    // Over capture or the graph the palette's key would throw work away.
    assert.isFalse(keyActs("palette", "things", capture));
    assert.isFalse(keyActs("palette", "things", graph));
  });

  it("only open help on the All projects page", () => {
    assert.isTrue(keyActs("help", null, none));
    assert.isFalse(keyActs("palette", null, none));
    assert.isFalse(keyActs("view-1", null, none));
  });

  it("ask the shell for the view, the palette, or the graph around the open thing", () => {
    assert.deepStrictEqual(
      keyAction("view-5", none, null),
      ShellAction.RequestedOpenView({ view: "inbox" }),
    );
    assert.deepStrictEqual(keyAction("palette", none, null), ShellAction.RequestedOpenPalette());
    assert.deepStrictEqual(
      keyAction("palette", palette, null),
      ShellAction.RequestedCloseOverlay(),
    );
    assert.deepStrictEqual(
      keyAction("graph", none, 12),
      ShellAction.RequestedOpenGraph({ id: 12 }),
    );
    assert.deepStrictEqual(
      keyAction("graph", none, null),
      ShellAction.RequestedOpenGraph({ id: null }),
    );
    assert.strictEqual(viewOfKey("view-1"), "needs-you");
    assert.isUndefined(viewOfKey("view-7"));
  });
});

describe("help", () => {
  it("lists each label once, and Escape under Anywhere", () => {
    const groups = helpRows(keysByGroup([OverlayKeys]));
    const move = groups.find(({ group }) => group === "Move");
    assert.deepStrictEqual(
      move?.rows.map((row) => row.label),
      ["1–6", "P", "⌘K or /"],
    );
    assert.deepStrictEqual(
      groups.find(({ group }) => group === "Anywhere")?.rows.map((row) => row.label),
      ["?", "esc"],
    );
  });

  it("adds Anywhere for Escape when no area declares a key there", () => {
    const only = declareKeys("x", [
      { id: "a", presses: [{ key: "a" }], label: "A", description: "a", group: "Act" },
    ]);
    assert.deepStrictEqual(
      helpRows(keysByGroup([only])).map(({ group }) => group),
      ["Act", "Anywhere"],
    );
  });
});
