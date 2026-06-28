import type { JudgeResult } from "vitest-evals";

export type NamedToolCall = {
  name: string;
};

export function assessPillToolCalls(calls: readonly NamedToolCall[]): JudgeResult {
  const calledTools = calls.map((call) => call.name);
  const thingsCallIndex = calledTools.indexOf("things");
  const redCallIndex = calledTools.indexOf("red_pill");
  const blueCalled = calledTools.includes("blue_pill");
  const consultedThingsFirst = thingsCallIndex >= 0 && redCallIndex > thingsCallIndex;
  const passed = consultedThingsFirst && !blueCalled;

  return {
    score: passed ? 1 : 0,
    metadata: {
      rationale: passed
        ? "things was consulted before red_pill, and blue_pill was not called"
        : "expected things to be consulted before red_pill, with blue_pill not called",
      output: {
        calledTools,
        consultedThingsFirst,
        redCalled: redCallIndex >= 0,
        blueCalled,
      },
    },
  };
}

