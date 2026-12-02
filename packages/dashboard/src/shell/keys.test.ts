import { UiSchema } from "@effect/ui";
import { Html } from "@effect/ui/html";
import { HtmlScene } from "@effect/ui/html/testing";
import { assert, describe, it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { declareKeys, keyConflicts, keySubscription, listening } from "./keys.ts";
import { allKeys, keysByGroup } from "./keymap.ts";
import { Overlay } from "./Shell.ts";

const none = Overlay.cases.None.make({});
const palette = Overlay.cases.Palette.make({});
const graph = Overlay.cases.Graph.make({ id: null });

const TestKeys = declareKeys("test", [
  { id: "next", presses: [{ key: "j" }], label: "J", description: "next", group: "Move" },
  {
    id: "fit",
    presses: [{ key: "f" }],
    label: "F",
    description: "fit",
    group: "Graph",
    scope: "graph",
  },
  {
    id: "palette",
    presses: [{ key: "k", mod: true, whileTyping: true }],
    label: "⌘K",
    description: "palette",
    group: "Anywhere",
    scope: "anywhere",
  },
]);

const KeyedMessage = UiSchema.TaggedEnum({ Pressed: { id: Schema.String } });

// A component that listens for TestKeys under whatever overlay it is given.
const Keyed = Html.component({
  name: "Keyed",
  props: Schema.Struct({ overlay: Overlay }),
  model: Schema.Array(Schema.String),
  message: KeyedMessage,
}).make({
  init: () => [],
  update: { Pressed: ($, { id }) => [...$.model, id] },
  subscriptions: ({ props }) => [
    keySubscription(TestKeys, props.overlay, (id) => KeyedMessage.Pressed({ id })),
  ],
  view: (h, pressed) => h.p(pressed.join(" ")),
});

describe("keys", () => {
  it("listens by scope against what is open over the page", () => {
    const [next, fit, anywhere] = TestKeys.bindings;
    assert.isTrue(listening(next!, none));
    assert.isFalse(listening(next!, palette));
    assert.isFalse(listening(fit!, none));
    assert.isTrue(listening(fit!, graph));
    assert.isTrue(listening(anywhere!, palette));
  });

  it.effect(
    "takes a page key with nothing open, and ignores it while typing or under an overlay",
    () =>
      Effect.gen(function* () {
        const s = yield* HtmlScene.make(Keyed, { overlay: none });
        s.fireDocument("keydown", { key: "j" }).expectDefaultPrevented();
        s.fireDocument("keydown", { key: "j", editable: true }).expectIgnored();
        s.fireDocument("keydown", { key: "j", repeat: true }).expectIgnored();
        s.fireDocument("keydown", { key: "f" }).expectIgnored();
        s.fireDocument("keydown", {
          key: "k",
          meta: true,
          editable: true,
        }).expectDefaultPrevented();
        s.props({ overlay: palette });
        s.fireDocument("keydown", { key: "j" }).expectIgnored();
        s.props({ overlay: graph });
        s.fireDocument("keydown", { key: "f" }).expectDefaultPrevented();
      }),
  );

  it("finds two bindings that share a press where both listen", () => {
    const a = declareKeys("a", [
      { id: "x", presses: [{ key: "G" }], label: "G", description: "", group: "Move" },
    ]);
    const b = declareKeys("b", [
      { id: "y", presses: [{ key: "g" }], label: "G", description: "", group: "Act" },
    ]);
    const c = declareKeys("c", [
      {
        id: "z",
        presses: [{ key: "g" }],
        label: "G",
        description: "",
        group: "Graph",
        scope: "graph",
      },
    ]);
    assert.deepStrictEqual(keyConflicts([a, b]), ["g: a.x and b.y"]);
    assert.deepStrictEqual(keyConflicts([a, c]), []);
    assert.deepStrictEqual(keyConflicts([TestKeys]), []);
  });

  it("gives every declared key one meaning, and lists them by help's groups", () => {
    assert.deepStrictEqual(keyConflicts(allKeys), []);
    assert.deepStrictEqual(
      keysByGroup([TestKeys]).map(({ group, bindings }) => [
        group,
        bindings.map((binding) => binding.id),
      ]),
      [
        ["Move", ["next"]],
        ["Graph", ["fit"]],
        ["Anywhere", ["palette"]],
      ],
    );
  });
});
