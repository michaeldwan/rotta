import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { frontierReasonTypes } from "../src/index.ts";
import {
  expectedFrontier,
  expectedReasons,
  readFrontier,
  seedFrontierFixture,
} from "../src/testing.ts";
import { layerMemoryDatabase } from "./layer.ts";

describe("frontier views", () => {
  it.effect("derive every frontier value and reason", () =>
    Effect.gen(function* () {
      const ids = yield* seedFrontierFixture;
      const { frontier, reasons } = yield* readFrontier(ids);
      assert.deepStrictEqual(frontier, expectedFrontier);
      assert.deepStrictEqual(reasons, expectedReasons);
    }).pipe(Effect.provide(layerMemoryDatabase())),
  );

  // The fixture derives every reason, so the exported list, which prime's
  // reference topic is checked against, is the derivation's vocabulary.
  it("frontierReasonTypes names exactly the reasons the fixture derives", () => {
    const derived = new Set(expectedReasons.map((reason) => reason.split(" ")[1]));
    assert.deepStrictEqual([...derived].toSorted(), [...frontierReasonTypes].toSorted());
  });
});
