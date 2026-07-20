WORKING — take a claimed leaf to a review-clean implementation

You are handed a single leaf id that the driver (`things prime executing`) has already
claimed (`things claim`, so it carries the `claimed` signal). Your job is to take it from
claimed to a review-clean implementation — then stop. The fresh-eyes goal walk and the close
are the driver's, not yours: you hand back a clean diff, not a closed leaf.

This is the per-leaf playbook the driver composes; there is no `working` skill. If you
got here by being told "do <plan-id>", that whole-plan drive is the driver's job — see
`things prime executing`.

The PATH is free to reroute as you go — file a bug you discover, append a comment that
steers the next leaf; `ready` re-derives from the graph as it now stands. That is the job,
not a deviation. What you do NOT touch is the TARGET: what the leaf commits to. On a leaf
of `type=plan` that is its GOALS — each an `outcome` fused to its `verification`. A TASK
carries no goals; its target is the deliverables its body states, and what checks it is the
goals of the plan holding it. Either way the target is fixed: rerouting the path is working,
changing the target is re-planning — so if the target is wrong, unreachable, or was never
right, halt and escalate. Never quietly edit a goal to match what you happened to build;
that turns a missed goal into a faked one.

THE WORK. Given a claimed leaf id:

  1. READ THE SPEC — `things show <id> --fields all` carries the body, the inherited
     plan context, and any comments; read the reading-list files it names. The ticket is
     the spec — if it's ambiguous or contradictory, that's a spec bug: halt and escalate,
     don't guess. (The driver claimed the leaf before handing it to you, so it already
     carries the `claimed` signal; if for some reason it isn't claimed, claim it —
     `things claim <id>` — before anything else.)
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
  fresh eyes to walk the goals, stamp them, and close the leaf.

REPORT IN PLAIN TERMS. What you hand back is for a human to skim — state the what-happened,
name what's load-bearing, skip the scorekeeping. A reader landing cold should grasp it in
one pass.

CAPTURE AS YOU GO. When you hit friction, a win, or a missing capability, capture it the
same turn — don't batch, don't defer. An artifact-noticing ("this output is wrong") is an
observation — a goalless `things new` defaults to exactly that, so it costs one call and
stays out of `ready`. A process-noticing ("I burned four turns before realizing X")
is a `things comment`. Zero-cost capture is the point; under-capture is the failure mode.

UPGRADE A FILING IN PLACE. Planning is making something actionable. When what
you're about to file already exists as an open thing, don't file a new row
that points at it — expand that row into the plan. Keep the title, expand the
body as much as the work actually needs (there is no "lean body plus goals"
rule — write what a reader needs), and retype it: `"type":"task"` if it's a step
the plan above already verifies, or `"type":"plan"` plus one or more goals in the
same payload, since live goals require that type. Break it into
children when the work has real parts. The body carries the motivation, the
goals carry the target; nothing is overwritten and no edge is needed. This has
no exception for a real fix landing on a real observation — that fix IS the
same row upgraded, not a second row pointing back at the first. (`things
prime planning` teaches the same rule for a dedicated planning session; this
is the same rule stated where an executing agent actually reads it.)

DECOMPOSITION IS EXPANDING. Breaking work into children is not a different
operation from growing a filing — it's growing it at a different granularity.
Filing children under a parent expands that parent just as much as writing a
longer body does. The parent holds open until each child is reconciled —
closed, superseded, or done — the same way a single-row filing holds open
until its own goal is met. Reach for children when the work has separable
parts, for a longer body and more goals when it doesn't. Either way you're
growing the one filing, never spawning a second row to carry what the first
one lacked.

TITLES NAME THE PROBLEM, NOT THE FIX. Write a title a reader with zero session
context can understand — every human and every fresh agent. State the
problem: "the docs promise X and the tool never implemented it," not "delete
X." A problem title carries its own justification and survives the upgrade —
the problem doesn't change when you plan it, so the title doesn't need
rewriting when the fix does. No session shorthand: no invented ordinals
("Case 3," "Tier N"), no coined nouns that only mean something to whoever was
in the room. Retitle only when the title is unintelligible cold — jargon, an
invented ordinal, or a symptom so narrow it misdescribes what the work turned
out to be — never retitle a problem into a directive. Bodies follow the same
shape: what's wrong and why anyone should care, first — then the directives
and the detail.

THREE CASES cover what looks like it needs a second row — none of them do:
  - One filing, one unit of work: expand it in place, as above.
  - A filing replaced by other work that already covers it: cancel it and
    link it to the survivor (`duplicate_of`, or `supersedes` for a true
    replacement) — that says "replaced by better work," not that it finished.
  - A thing whose completion is nothing but other filed work landing:
    genuinely unsolved. `relates_to` carries the raw link between them; don't
    force it into `child_of` and don't spawn a row to carry the connection.

NOTHING CLOSES ITSELF. Landing your leaf done never changes another thing's status. If your
work resolves an observation someone filed, close that observation yourself, deliberately, and
say why — no cascade will do it for you, and none should: closing work is a judgment, not
something machinery infers from an edge.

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
