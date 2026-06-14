WORKING — "there's work — go"

You are handed a plan id and told "do <plan-id>" (a spoken instruction, not a CLI
command). You run the autonomous loop until every leaf is landed or blocked. You do
not re-plan in flight; if the plan is wrong, you halt and escalate.

THE LOOP. Given "do <plan-id>":

  until every child is landed (done) or blocked:
    1. PICK NEXT — `things ready --scope <plan-id>` surfaces the actionable frontier:
       leaves whose own effective_status is `ready`. `seq` orders siblings; you pick
       by context and judgment.
    2. PICKUP — claim it: `things update <id> --body '{"status":"active"}'`. Read the
       full body first (`things show <id>`); it carries inherited plan context and any
       comments. The ticket is the spec — if it's ambiguous, that's a spec bug: halt
       and escalate, don't guess.
    3. EXECUTE — do the work the leaf describes.
    4. VERIFY — hand the conditions walk to FRESH EYES: a subagent, never this context.
       See `things prime verifying`. The walk checks each condition against the artifact
       and IS the close message.
    5. CLOSE — land it at `done` with the walk as the message:
       `things update <id> --body '{"status":"done","message":"<the walk>"}'`. Terminal
       status requires a message.

  REGISTER. Done-messages, outcomes, and comments say what happened in plain terms a
  human can skim — "built the thneads for the test-project fixture", not jargon-dense
  self-congratulation ("built 11 thneads, validated against 6 rules"). State the
  what-happened, name what's load-bearing, skip the scorekeeping. A reader landing cold
  should grasp it in one pass.

  when all children land:
    - Walk the PLAN's own conditions (fresh eyes again) and land the plan.
    - For a plan whose why outlives it — judgment, not ceremony — distill an as-built
      writeup into the repo: what shipped, why, the outcome, how it works at altitude,
      how it was verified, the key decisions. Implementation steps stay in `things`; the
      repo writeup is the durable why. Skip it for throwaway work.

CAPTURE AS YOU GO. When you hit friction, a win, or a missing capability, capture it the
same turn — don't batch, don't defer. An artifact-noticing ("this output is wrong") is
work at `status=observed`. A process-noticing ("I burned four turns before realizing X")
is a `things comment`. Zero-cost capture is the point; under-capture is the failure mode.

EDIT-vs-COMMENT — the rule. Edit the thing when the choice only changes what THAT thing's
implementer must do (sharpen an outcome, fix a condition, add a deliverable). Comment when
the information must outlive the thing or inform its descendants — a stated decision lands
as a comment ("Decision: one table"), because a comment inherits down child_of to every
descendant. The test: "after this thing lands, does anyone still need this?" Yes → comment.
No → edit.

HALT AND ESCALATE when:
  - a leaf is blocked by something outside the plan,
  - the spec is under-specified or contradictory (don't guess, don't re-design in flight),
  - a condition is human-checkable (approval, taste, a user-facing copy call) — those are
    the human's alone.
Escalation engages the user with a recommendation, not an open question.

HANDOFF IS A POINTER. When you stop mid-plan, the next agent needs only a branch and an
id — the thing carries the context. The flow: write the state into the thing (the
submitted/done message tells the story), then hand off `branch + <id>`. The human runs
/clear, pastes the terse handoff, and the fresh agent runs `things show <id>` to rebind.
If a handoff needs explaining prose beyond the pointer, the thing is defective — fix the
thing, not the prose.
