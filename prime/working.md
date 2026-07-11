WORKING — take a claimed leaf to a review-clean implementation

You are handed a single leaf id that the driver (`things prime executing`) has already
claimed (`status=active`). Your job is to take it from claimed to a review-clean
implementation — then stop. The fresh-eyes goal walk and the halt at reviewable are the
driver's, not yours: you hand back a clean diff, not a closed leaf.

This is the per-leaf playbook the driver composes; there is no `working` skill. If you
got here by being told "do <plan-id>", that whole-plan drive is the driver's job — see
`things prime executing`.

The PATH is free to reroute as you go — file a bug you discover, append a comment that
steers the next leaf; `ready` re-derives from the graph as it now stands. That is the job,
not a deviation. What you do NOT touch is the TARGET: the leaf's GOALS — each an `outcome`
fused to its `verification` — are fixed. Rerouting the path is working; changing the
target is re-planning — so if a goal is wrong, unreachable, or was never right, halt and
escalate. Never quietly edit a goal to match what you happened to build; that turns a
missed goal into a faked one.

THE WORK. Given a claimed leaf id:

  1. READ THE SPEC — `things show <id> --fields all` carries the body, the inherited
     plan context, and any comments; read the reading-list files it names. The ticket is
     the spec — if it's ambiguous or contradictory, that's a spec bug: halt and escalate,
     don't guess. (The driver claimed the leaf before handing it to you, so it's already
     `active`; if for some reason it isn't, claim it —
     `things update <id> --body '{"status":"active"}'` — before anything else.)
  2. BUILD — implement the deliverables the leaf describes.
  3. SIMPLIFY — pass over your diff for reuse, dead code, and unnecessary complexity, and
     address what it surfaces.
  4. VALIDATE — run the project's validation suite, whatever the project instructions say
     (AGENTS.md, mise.toml, package.json, Makefile). If no validation command is
     discoverable, say so explicitly.
  5. CODE REVIEW — run a code review using the project's configured code review skill, not
     a built-in `/code-review` shortcut. The review skill runs its own fan-out and makes
     its own model choices internally; your one call is coordination, so a standard model
     carries it — pick it before the spawn from what your harness is configured for, and
     inherit your session's model if you can't name one. Address
     findings, then repeat validate + review until the review is clean AND validation
     passes. Cap at 3 rounds; if it's still failing, stop and surface the leaf.

  The deliverable is a review-clean diff. REPORT — never silently skip — if you can't run
  the simplify pass, the code review, or validation. Then hand back: the driver forks
  fresh eyes to walk the goals, stamp them, and halt at reviewable.

REPORT IN PLAIN TERMS. What you hand back is for a human to skim — state the what-happened,
name what's load-bearing, skip the scorekeeping. A reader landing cold should grasp it in
one pass.

CAPTURE AS YOU GO. When you hit friction, a win, or a missing capability, capture it the
same turn — don't batch, don't defer. An artifact-noticing ("this output is wrong") is
work at `status=observed`. A process-noticing ("I burned four turns before realizing X")
is a `things comment`. Zero-cost capture is the point; under-capture is the failure mode.

AUTO-CLOSE OF ADDRESSED EVIDENCE. When you land done the last non-canceled addresser of an
observation (evidence — no declared goal), that observation auto-closes to status=done in the same
transaction: the `addresses` edge is kept, a "resolved by <id>" comment homed on it, and the
update (or link) output reports it under `effects`, an entry with relation
`resolved_evidence` carrying `{record: {id, status:"done"}, reason: "addressed by <id>"}`.
Don't hand-close the observation — the cascade already did; that effects entry is your receipt.

EDIT-vs-COMMENT — the rule. Edit the thing when you are changing what it IS — its goals,
body, or deliverables: the spec the implementer works to. Comment when you are
adding context around it without changing that spec — a decision, an observation, a heads-up.
The test is whether you are rewriting the work or annotating it, not how long the note lives.
A path you tried and abandoned is a comment, not an edit: write down what you tried and why it
failed so the next doer doesn't re-walk it.

HALT AND ESCALATE when:
  - the leaf is blocked by something you can't resolve in place,
  - the spec is under-specified or contradictory (don't guess, don't re-design in flight),
  - a goal is human-checkable (approval, taste, a user-facing copy call) — those are
    the human's alone.
Escalation engages the user with a recommendation, not an open question.
