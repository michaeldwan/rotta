import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { contentDigest, digestFields, sha256 } from "../src/contentDigest.ts";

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

describe("digestFields", () => {
  it.effect("is the first 128 bits of SHA-256 over each part's length and bytes", () =>
    Effect.gen(function* () {
      // printf '\0\0\0\2ab\0\0\0\1c' | shasum -a 256
      assert.strictEqual(hex(yield* digestFields(["ab", "c"])), "f2939f903016e5bb29b1e4a61cdbd376");
    }),
  );

  it.effect("tells apart lists that join to the same text, NULs included", () =>
    Effect.gen(function* () {
      const digests = [
        yield* digestFields(["ab", "c"]),
        yield* digestFields(["a", "bc"]),
        yield* digestFields(["a\0b"]),
        yield* digestFields(["a", "b"]),
        yield* digestFields(["a", "b", ""]),
      ].map(hex);
      assert.strictEqual(new Set(digests).size, digests.length);
    }),
  );
});

describe("sha256", () => {
  it.effect("matches crypto.subtle across block boundaries and multibyte text", () =>
    Effect.gen(function* () {
      const inputs = [0, 1, 55, 56, 63, 64, 65, 119, 120, 1000].map((n) =>
        new TextEncoder().encode("é".repeat(n % 7) + "x".repeat(n)),
      );
      for (const input of inputs) {
        const expected = yield* Effect.promise(() => crypto.subtle.digest("SHA-256", input));
        assert.strictEqual(hex(sha256(input)), hex(new Uint8Array(expected)));
      }
    }),
  );
});
