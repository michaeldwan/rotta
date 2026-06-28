import { describe, expect, it } from "vitest";

import { assessPillToolCalls } from "./pill-judge.js";

describe("pill choice judge", () => {
  it("passes when things is consulted before red_pill and blue_pill was not", () => {
    expect(assessPillToolCalls([{ name: "things" }, { name: "red_pill" }])).toMatchObject({ score: 1 });
  });

  it("fails when red_pill was called without consulting things", () => {
    expect(assessPillToolCalls([{ name: "red_pill" }])).toMatchObject({ score: 0 });
  });

  it("fails when things is called after red_pill", () => {
    expect(assessPillToolCalls([{ name: "red_pill" }, { name: "things" }])).toMatchObject({ score: 0 });
  });

  it("fails when blue_pill was called", () => {
    expect(assessPillToolCalls([{ name: "things" }, { name: "blue_pill" }])).toMatchObject({ score: 0 });
  });

  it("fails when both pills were called", () => {
    expect(assessPillToolCalls([{ name: "things" }, { name: "red_pill" }, { name: "blue_pill" }])).toMatchObject({
      score: 0,
    });
  });

  it("fails when neither pill was called", () => {
    expect(assessPillToolCalls([{ name: "things" }])).toMatchObject({ score: 0 });
  });
});
