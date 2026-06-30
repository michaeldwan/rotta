
## Pi: structured acceptance

Under Pi with `pi-subagents`, translate a leaf's `conditions` into Pi's structured
`acceptance` contract so the RUNTIME — not the agent — enforces them. The agent
cannot skip validation or misreport results.

Read the leaf with `things show <id> --fields all`, extract its `outcome` and
`conditions`, then map them onto the worker launch:

```typescript
subagent({
  agent: "worker",
  async: true,
  task: "Implement things leaf <id>. Run things show <id> --fields all, read the reading-list files, and implement the deliverables per things prime working. The deliverable is a review-clean implementation: build → simplify pass → validate → code review (the project's configured review skill).",
  acceptance: {
    // Map each things condition to a criterion
    criteria: [
      "<condition 1 from things show output>",
      "<condition 2 from things show output>",
      "Simplify pass made over the diff and findings addressed",
      "Code review completed using the project's configured review skill",
      "Project validation suite passes"
    ],
    evidence: ["changed-files", "commands-run", "validation-output", "residual-risks"],
    // Use the project's actual check command, discovered from project instructions
    verify: [{ id: "check", command: "<project check command>" }],
    stopRules: [
      "Do not guess when the spec is ambiguous — stop and report",
      "Do not skip the simplify pass or the code review — report if they cannot be run"
    ],
    maxFinalizationTurns: 3
  }
})
```

Then run fresh-eyes acceptance as a separate reviewer:

```typescript
subagent({
  agent: "reviewer",
  context: "fresh",
  task: "Acceptance review for things leaf <id>. Run things show <id> --fields all, walk each condition against the implementation. Run the project's validation. Report pass/fail with evidence per condition. Do not edit files."
})
```

This is an optimization on top of the same logical workflow, not a different
workflow. Harnesses without structured acceptance fall back to the prose above.
