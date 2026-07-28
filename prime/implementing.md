IMPLEMENTING — take a claimed unit to a review-clean implementation

You are handed a single UNIT id. A unit is the smallest unit of work: a task, or a plan with
nothing open under it — what `things ready` hands you. The executor (`things prime executing`)
has already claimed it (`things claim`, so it carries the `claimed` signal). Take it from
claimed to a review-clean implementation — meaning the project's own checks pass and its
code review has no findings left to address, per step 5 below — then stop. The goal walk
and the close are the executor's, not yours: you hand back a clean diff, not a closed unit.

This is the per-unit playbook the executor composes; there is no `implementing` skill. If you
got here by being told "do <plan-id>", that whole-plan drive is the executor's job — see
`things prime executing`.

THE WORK. Given a claimed unit id:

  1. READ THE SPEC — `things show <id> --fields all` carries the body, the inherited plan
     context, and any comments; read the reading-list files it names. The ticket is the
     spec — if it's ambiguous or contradictory, that's a spec bug: halt and escalate,
     don't guess. (The executor claimed the unit before handing it to you; if for some
     reason it isn't claimed, `things claim <id>` before anything else.)
  2. BUILD — implement the deliverables the unit describes.
  3. SIMPLIFY — pass over your diff for reuse, dead code, and unnecessary complexity, and
     address what it surfaces.
  4. VALIDATE — run the checks the project declares: tests, lint, a build, whatever its
     own instructions (its AGENTS.md or the like) name. Read them for the command. `things`
     defines the slot, not the content: if the project declares none, say so explicitly and
     run nothing — don't invent a check it never asked for.
  5. CODE REVIEW — run a code review using the project's configured code review skill, not
     a built-in `/code-review` shortcut. The code review skill runs its own fan-out and makes
     its own model choices internally; your one call is coordination, so a standard model
     carries it — pick it before the spawn from what your harness is configured for, and
     inherit your session's model if you can't name one. Address findings, then repeat
     validate + code review until the code review is clean AND validation passes. Cap at
     3 rounds; if it's still failing, stop and surface the unit.

  The deliverable is a review-clean diff. REPORT — never silently skip — if you can't run
  the simplify pass, the code review, or validation. Then hand back: the executor walks the
  goals, stamps them, and closes the unit.

REPORT IN PLAIN TERMS. What you hand back is for a human to skim — state what happened,
name what's load-bearing, skip the scorekeeping. A reader landing cold should grasp it in
one pass.

CAPTURE AS YOU GO. When you hit friction, a win, or a missing capability, capture it the
same turn — don't batch, don't defer. An artifact-noticing ("this output is wrong") is a
note: file it and link it under the plan (`child_of`), where it waits out of `ready` for
delivery review — not in the global inbox. A process-noticing ("I burned four turns before
realizing X") is a `things comment` on the relevant thing. Zero-cost capture is the point;
under-capture is the failure mode.

HALT AND ESCALATE when:
  - the unit is blocked by something you can't resolve in place,
  - the spec is under-specified or contradictory (don't guess, don't re-design in flight),
  - the target is wrong or unreachable — a plan's goals or a task's stated deliverables.
    Rerouting the path is your job; changing the target is re-planning. Editing a goal to
    match what you built hides the miss instead of reporting it. Halt instead.
Escalation engages the user with a recommendation, not an open question.
