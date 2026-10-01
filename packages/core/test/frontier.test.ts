import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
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
});
