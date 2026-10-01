import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { contentDigest } from "../src/contentDigest.ts";

const hex = (bytes: Uint8Array) =>
  Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");

describe("contentDigest", () => {
  it.effect("is the first 128 bits of SHA-256 over outcome, NUL, verification", () =>
    Effect.gen(function* () {
      // printf 'ship it\0run the suite' | shasum -a 256
      assert.strictEqual(
        hex(yield* contentDigest("ship it", "run the suite")),
        "030ee0e284153960776d485c46e66c4d",
      );
    }),
  );

  it.effect("keeps the split between outcome and verification", () =>
    Effect.gen(function* () {
      assert.notStrictEqual(
        hex(yield* contentDigest("ab", "c")),
        hex(yield* contentDigest("a", "bc")),
      );
    }),
  );
});
