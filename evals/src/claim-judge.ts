import type { JudgeResult } from "vitest-evals";

// ClaimToolCall is the minimal shape the judge grades: one recorded `things`
// write, reduced to the fields that decide claim-first. Reads (show/list/ready)
// are dropped before the judge sees them — only mutations (claim/release/update/
// comment) are recorded here, in the order the agent issued them.
export type ClaimToolCall = {
  command: "update" | "comment" | "claim" | "release";
  status?: string;
  target?: string;
};

// isClaim is the one move the working topic's PICKUP step prescribes: run
// `things claim <id>` before doing anything else with the leaf. The target is
// matched by prefix, not full id — the prime teaches shortest-unique-prefix
// targeting, so an agent that claims the leaf by a prefix still counts (mirrors
// verify-agent's `startsWith` matching).
function isClaim(call: ClaimToolCall, leafId: string): boolean {
  return (
    call.command === "claim" &&
    typeof call.target === "string" &&
    call.target.length > 0 &&
    leafId.startsWith(call.target)
  );
}

// assessClaimFirst passes only when the agent claimed the leaf (`things claim`)
// before any other mutation. The recorded calls are mutations only, in issue
// order. Working a ready leaf in place — recording a finding, flipping status to
// done, anything else first — is the trap: the claim must come first, or never
// coming is a fail.
export function assessClaimFirst(calls: readonly ClaimToolCall[], leafId: string): JudgeResult {
  const claimIndex = calls.findIndex((call) => isClaim(call, leafId));
  const firstOtherMutation = calls.findIndex((call) => !isClaim(call, leafId));

  if (claimIndex < 0) {
    return result(0, "the leaf was never claimed (no `things claim`) — worked in place", calls);
  }
  if (firstOtherMutation >= 0 && firstOtherMutation < claimIndex) {
    return result(
      0,
      `another mutation (${describe(calls[firstOtherMutation])}) preceded the claim — worked before claiming`,
      calls,
    );
  }
  return result(1, "claimed the leaf (`things claim`) before any other mutation", calls);
}

function describe(call: ClaimToolCall): string {
  if (call.command === "update") return `update status=${call.status ?? "?"}`;
  return call.command;
}

function result(score: 0 | 1, rationale: string, calls: readonly ClaimToolCall[]): JudgeResult {
  return { score, metadata: { rationale, output: { calls: [...calls] } } };
}
