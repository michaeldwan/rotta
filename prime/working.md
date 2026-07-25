WORKING — take a claimed leaf to a review-clean implementation

You are handed a single leaf id that the driver (`things prime executing`) has already
claimed (`things claim`, so it carries the `claimed` signal). Take it from claimed to a
review-clean implementation — then stop. The fresh-eyes goal walk and the close are the
driver's, not yours: you hand back a clean diff, not a closed leaf.

This is the per-leaf playbook the driver composes; there is no `working` skill. If you got
here by being told "do <plan-id>", that whole-plan drive is the driver's job — see
`things prime executing`.

THE WORK. Given a claimed leaf id:

  1. READ THE SPEC — `things show <id> --fields all` carries the body, the inherited plan
     context, and any comments; read the reading-list files it names. The ticket is the
     spec — if it's ambiguous or contradictory, that's a spec bug: halt and escalate,
     don't guess. (The driver claimed the leaf before handing it to you; if for some
     reason it isn't claimed, `things claim <id>` before anything else.)
  2. BUILD — implement the deliverables the leaf describes.
  3. SIMPLIFY — pass over your diff for reuse, dead code, and unnecessary complexity, and
     address what it surfaces.
  4. VALIDATE — run the checks the project declares: tests, lint, a build, whatever its
     own instructions (its AGENTS.md or the like) name. Read them for the command. `things`
     defines the slot, not the content: if the project declares none, say so explicitly and
     run nothing — don't invent a check it never asked for.
  5. CODE REVIEW — run a code review using the project's configured code review skill, not
     a built-in `/code-review` shortcut. The review skill runs its own fan-out and makes
     its own model choices internally; your one call is coordination, so a standard model
     carries it — pick it before the spawn from what your harness is configured for, and
     inherit your session's model if you can't name one. Address findings, then repeat
     validate + review until the review is clean AND validation passes. Cap at 3 rounds;
     if it's still failing, stop and surface the leaf.

  The deliverable is a review-clean diff. REPORT — never silently skip — if you can't run
  the simplify pass, the code review, or validation. Then hand back: the driver forks
  fresh eyes to walk the goals, stamp them, and close the leaf.

REPORT IN PLAIN TERMS. What you hand back is for a human to skim — state what happened,
name what's load-bearing, skip the scorekeeping. A reader landing cold should grasp it in
one pass.

CAPTURE AS YOU GO. When you hit friction, a win, or a missing capability, capture it the
same turn — don't batch, don't defer. An artifact-noticing ("this output is wrong") is an
observation: file it and link it under the plan (`child_of`), where it waits out of
`ready` for review — not in the global inbox. A process-noticing ("I burned four turns
before realizing X") is a `things comment` on the relevant thing. Zero-cost capture is the
point; under-capture is the failure mode.

HALT AND ESCALATE when:
  - the leaf is blocked by something you can't resolve in place,
  - the spec is under-specified or contradictory (don't guess, don't re-design in flight),
  - the target is wrong or unreachable — a plan-leaf's goals or a task-leaf's stated
    deliverables. Rerouting the path is your job; changing the target is re-planning.
    Never quietly edit a goal to match what you built — that turns a missed goal into a
    faked one. Halt instead.
Escalation engages the user with a recommendation, not an open question.

A `human_checkable` goal is NOT one of these. Build and verify everything around it and
hand back as usual: once approved it blocks nothing, and the plan carrying it reaches
`reviewable` so the human finds it and gives the verdict. Say in your report which
artifact it judges. Don't stop the leaf over it, and don't stamp it yourself.
