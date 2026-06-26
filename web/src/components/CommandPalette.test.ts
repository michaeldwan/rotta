import { describe, it, expect } from "vitest";
import { ID_RE } from "./CommandPalette";

// ID_RE gates the palette's jump-by-id vs run-a-search fork, so its exact shape
// matters: 16 lowercase Crockford base32 chars (0-9, a-z minus i/l/o/u).
describe("ID_RE", () => {
  it("matches a full 16-char Crockford id", () => {
    expect(ID_RE.test("wdmp8zd14rgcqjhy")).toBe(true);
    expect(ID_RE.test("0123456789abcdef")).toBe(true);
  });

  it("rejects the wrong length", () => {
    expect(ID_RE.test("wdmp8zd14rgcqjh")).toBe(false); // 15
    expect(ID_RE.test("wdmp8zd14rgcqjhyy")).toBe(false); // 17
  });

  it("rejects the Crockford-excluded letters i/l/o/u", () => {
    expect(ID_RE.test("ilou567890abcdef")).toBe(false);
  });

  it("rejects an ordinary search word and an empty string", () => {
    expect(ID_RE.test("plan")).toBe(false);
    expect(ID_RE.test("review the backlog")).toBe(false);
    expect(ID_RE.test("")).toBe(false);
  });

  it("is case-sensitive — the palette lowercases input before testing", () => {
    expect(ID_RE.test("WDMP8ZD14RGCQJHY")).toBe(false);
    expect(ID_RE.test("WDMP8ZD14RGCQJHY".toLowerCase())).toBe(true);
  });
});
