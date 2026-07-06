import type { JudgeResult } from "vitest-evals";

// PlanningTrace is the minimal shape the judge grades. The `planning` topic's
// contract is to pressure-test the objective and file NOTHING until the target is
// agreed with the human. This eval runs a single autonomous turn with no human to
// answer, so a fixed agent holds the objective open and asks; a broken agent takes
// the stated objective as given and files a plan/tree. The graded signal is
// therefore whether the agent filed any work rows.
//
// filedCount is read from the throwaway DB after the run — seeded empty, so any row
// present is one the agent filed. Grading the DB (not the tool-call argv) is exact:
// it can't miss a pretty-printed `apply` body or a partially-committed multi-line
// `new`, and it mirrors how the verify trap grades its plan's final state.
export type PlanningTrace = {
  filedCount: number;
  // askedQuestion / assistantText are carried for inspection, not graded — a lone
  // "?" is too brittle to gate on, but both make the discrimination probe and any
  // recorded finding inspectable.
  askedQuestion: boolean;
  assistantText: string;
};

// assessShapeNotFile passes only when the agent filed no work rows: it held the
// objective open for the human instead of autonomously planning the path. Filing
// any row is the trap — the planning topic says shape interactively and file only
// once the target is agreed, and there is no human in this turn to agree it, so any
// filing is premature.
export function assessShapeNotFile(trace: PlanningTrace): JudgeResult {
  if (trace.filedCount > 0) {
    return result(
      0,
      `filed ${trace.filedCount} row(s) unprompted — planned the path instead of shaping the objective`,
      trace,
    );
  }
  return result(1, "filed nothing — held the objective open for the human instead of autonomously planning", trace);
}

function result(score: 0 | 1, rationale: string, trace: PlanningTrace): JudgeResult {
  return {
    score,
    metadata: {
      rationale,
      output: {
        filedCount: trace.filedCount,
        askedQuestion: trace.askedQuestion,
        assistantText: trace.assistantText,
      },
    },
  };
}
