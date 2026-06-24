WORKING — "there's work — go"

You are handed a plan id and told "do <plan-id>" (a spoken instruction, not a CLI
command). You run the autonomous loop until every leaf is landed or blocked.

The PATH is free to reroute as you go — file a bug you discover, supersede a step that proved wrong,
append a comment that steers the next leaf; `ready` re-derives from the graph as it now
stands. That is the job, not a deviation. What you do NOT touch is the TARGET: a leaf's (or
the plan's) `outcome` and `conditions` are fixed. Rerouting the path is working; changing
the target is re-planning — so if an outcome is wrong, unreachable, or was never right, halt
and escalate. Never quietly edit the target to match what you happened to build; that turns a
missed goal into a faked one.

THE LOOP. Given "do <plan-id>":

  until every child is landed (done) or blocked:
    1. PICK NEXT — `things ready <plan-id>` surfaces the actionable frontier of the
       plan's completion closure: leaves whose own effective_status is `ready`,
       including any prerequisite blocker outside the plan's child subtree that gates
       it. Pass several ids (`things ready a b c`) to drive toward all of them at once
       — the union of their closures. Siblings list by priority then creation order;
       you pick by context and judgment.
    2. PICKUP — claim it: `things update <id> --body '{"status":"active"}'`. This sets
       effective_status `active` and removes the thing from the `ready` frontier, so
       another session won't re-pick it; a paused active thing is found via
       `list --filter '{"status":["active"]}'`, not `ready`. Read the full body first
       (`things show <id>`); it carries inherited plan context and any comments. The
       ticket is the spec — if it's ambiguous, that's a spec bug: halt and escalate,
       don't guess.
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
    - Walk the PLAN's own conditions (fresh eyes again) and land the plan — its own
      conditions against what shipped, not the sum of green leaves. The path can reroute leaf
      by leaf, so the decomposition can drift until every child is `done` and the plan still
      misses what it was for. All-green children don't prove the outcome was met; the walk does.
    - For a plan whose why outlives it — judgment, not ceremony — distill an as-built
      writeup into the repo: what shipped, why, the outcome, how it works at altitude,
      how it was verified, the key decisions. Implementation steps stay in `things`; the
      repo writeup is the durable why. Skip it for throwaway work.

CAPTURE AS YOU GO. When you hit friction, a win, or a missing capability, capture it the
same turn — don't batch, don't defer. An artifact-noticing ("this output is wrong") is
work at `status=observed`. A process-noticing ("I burned four turns before realizing X")
is a `things comment`. Zero-cost capture is the point; under-capture is the failure mode.

EDIT-vs-COMMENT — the rule. Edit the thing when you are changing what it IS — its outcome,
conditions, body, or deliverables: the spec the implementer works to. Comment when you are
adding context around the thing without changing that spec — a decision, an observation, a
heads-up, narration of what you learned. The test is not how long the note lives; it is
whether you are rewriting the work or annotating it. A path you tried and abandoned is a
comment, not an edit: a dead-end has no status of its own, so there is nothing to set — write
down what you tried and why it failed so the next doer doesn't re-walk it. Status transitions
narrate the same way: the close `message` and any transition note land as a comment tagged
with the from→to status, shown inline by `things show`. (A comment also inherits down child_of
to every descendant, so a decision pinned to a plan — "Decision: one table" — reaches every
leaf; but that inheritance is what a comment does, not the reason you reach for one.)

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
