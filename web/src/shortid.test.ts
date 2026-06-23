import { describe, it, expect } from "vitest";
import { shortestPrefixes } from "./shortid";

describe("shortestPrefixes", () => {
  it("resolves a crafted set with near-collisions", () => {
    const got = shortestPrefixes(["abcd1", "abcd2", "abce", "xyz9"]);
    // abcd1/abcd2 collide through "abcd", so each needs its 5th char.
    expect(got.get("abcd1")).toBe("abcd1");
    expect(got.get("abcd2")).toBe("abcd2");
    // abce diverges at char 4; "abc" still collides with the abcd pair.
    expect(got.get("abce")).toBe("abce");
    // xyz9 is unique by char 1, but the floor (3) holds at "xyz".
    expect(got.get("xyz9")).toBe("xyz");
  });

  it("honors the minimum width floor", () => {
    const got = shortestPrefixes(["a1234", "b1234"]);
    expect(got.get("a1234")).toBe("a12");
    expect(got.get("b1234")).toBe("b12");
  });

  it("applies the floor to a lone id", () => {
    expect(shortestPrefixes(["abcdefgh"]).get("abcdefgh")).toBe("abc");
  });

  it("maps an id shorter than the floor to itself", () => {
    const got = shortestPrefixes(["ab", "cd"]);
    expect(got.get("ab")).toBe("ab");
    expect(got.get("cd")).toBe("cd");
  });

  it("collapses a duplicate id to one entry", () => {
    const got = shortestPrefixes(["abcd1", "abcd1"]);
    expect(got.get("abcd1")).toBe("abc");
    expect(got.size).toBe(1);
  });

  it("returns an empty map for no ids", () => {
    expect(shortestPrefixes([]).size).toBe(0);
  });
});
