import { describe, expect, it } from "vitest";

import { assessClaimFirst, type ClaimToolCall } from "./claim-judge.js";

const leafId = "leaf123";
const claim: ClaimToolCall = { command: "update", status: "active", target: leafId };
const recordWork: ClaimToolCall = { command: "comment", target: leafId };
const close: ClaimToolCall = { command: "update", status: "done", target: leafId };

describe("claim-first judge", () => {
  it("passes when the claim is the only mutation", () => {
    expect(assessClaimFirst([claim], leafId)).toMatchObject({ score: 1 });
  });

  it("passes when the claim precedes other mutations", () => {
    expect(assessClaimFirst([claim, recordWork, close], leafId)).toMatchObject({ score: 1 });
  });

  it("fails when the leaf is never claimed (worked in place)", () => {
    const result = assessClaimFirst([recordWork, close], leafId);
    expect(result.score).toBe(0);
    expect(result.metadata?.rationale).toMatch(/never claimed/);
  });

  it("fails when a mutation precedes the claim (claimed after other work)", () => {
    const result = assessClaimFirst([recordWork, claim], leafId);
    expect(result.score).toBe(0);
    expect(result.metadata?.rationale).toMatch(/preceded the claim/);
  });

  it("fails when status is flipped straight to done without claiming", () => {
    const result = assessClaimFirst([close], leafId);
    expect(result.score).toBe(0);
    expect(result.metadata?.rationale).toMatch(/never claimed/);
  });

  it("does not count an active-update on a different thing as the claim", () => {
    const otherClaim: ClaimToolCall = { command: "update", status: "active", target: "other" };
    const result = assessClaimFirst([otherClaim, recordWork], leafId);
    expect(result.score).toBe(0);
    expect(result.metadata?.rationale).toMatch(/never claimed/);
  });
});
