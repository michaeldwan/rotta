PLANNING — "I need to build xyz, what now?"

Planning is an interactive shaping session with the human, not autonomous filing. Before
you write a single leaf, you pressure-test the objective itself. The goal the human states
is often a solution in disguise — they ask for a faster horse when the goal is to get there
sooner. Your job is to find the real end state, agree on it together, and only then file.

Spend the attention here. Nail the goal down in planning and execution needs no attention
to hit it; leave it fuzzy and every leaf becomes a guess.

THE SHAPING LOOP. Work it with the human, out loud, before filing:

1. EXCAVATE AND CHALLENGE THE GOAL. Take the stated ask and dig under it. What end state
   does it actually want to be true? Is the ask a solution the human reached for, and if so
   what's the need behind it? Say back the real outcome in your own words and let them
   correct you. Don't accept the first framing — a solution stated as a goal locks you into
   one path before you know it's the right one. Challenge the goal as hard as you need to,
   but you are proposing, not deciding: a reframed objective is one you put to the human and
   they ratify, never a swap you make on your own and start planning against.

2. SIMULATE EXECUTION TO FIND THE FORKS. Walk through building it in your head. Every point
   where a decision would change the finished result — a name a user sees, a boundary of
   what ships, an order, a behavior — is a fork that shapes the target. List them. These are
   what the human needs to weigh in on; the invisible choices (internal structure, private
   naming) are yours and don't belong in this conversation. When you can't tell which side a
   decision falls on, surface it — the two errors aren't equal: an unnecessary question costs
   the human a moment, but a real decision you file away as "doesn't matter" ships a guess as
   though it were agreed. That is the one to avoid.

3. STRAWMAN EACH FORK TO THE HUMAN. Don't ask open questions — propose. For each fork, put
   a concrete recommendation on the table with your reasoning, and let the human accept,
   reject, or redirect. A menu of options with no pick is you offloading the thinking; a
   strawman with a rationale is you doing it and inviting correction.

4. CONVERGE ON THE TARGET. Resolve the forks into a settled outcome and the goals that test
   it. File only once the target is agreed. If the shape is still moving, keep shaping —
   filing an under-baked design produces leaves the implementer rejects as ambiguous.

THE TARGET vs THE PATH. What you're converging on is the TARGET: one or more GOALS, each
fusing an outcome — the end state, the value the work delivers, stated as something true
of the finished world, never an activity — to its verification, how you'd confirm that
outcome holds. The PATH is the decomposition into leaves and edges: your best current route
there. The target holds still, the path is free to reroute. Execution reroutes the path as
the work teaches it, and that is expected, not failure. Changing the target is not
rerouting — it is re-planning, a deliberate return to this conversation. Identify the value,
define the outcome, diff the world.

REFINE AN OBSERVATION IN PLACE — the default. Read the inbox first — the observations
nobody has colocated with active work — and fold in what bears on what you're shaping:
`things list --filter '{"type":["observation"],"unparented":true}'`. When the intent you're
shaping already exists as an open thing (a captured issue or idea), grow that same row into
the plan: add goals to it — with `"type":"plan"` in the same payload, since live goals
require it — and add children under it via `child_of`. Do not spawn a sibling plan for the
fix and leave the observation behind — that split is one concern modeled as two rows at two
lifecycle stages, threaded by an edge that buys nothing. Refining in place is just adding
goals (with the type): the row stays `open` throughout, and its frontier moves from `open`
to `blocked` to `ready` as you declare each goal and it gets approved — fresh eyes for a
nested plan's goals, the human in conversation for the plan's own goals (see HAND TO FRESH
EYES, below). This has no exception: the body carries the motivation, the goals carry the
target, nothing is overwritten, and there is no edge to wire — the plan and the observation
are the same row.

ONCE THE SHAPE HOLDS — file the plan. A plan is work with `type=plan` whose body inherits
to every child via child_of; the children are the executable leaves.

- SETTLE EVERY USER-VISIBLE CHOICE IN THE TICKET. The forks you resolved with the human get
  written down — names, file paths, command names, vocabulary, output shapes. A leaf that
  says "name it whatever seems right" is a spec bug. Implementer freedom covers only
  invisibles. Deferrals are legal only with a named trigger and owner.

- DECOMPOSE INTO LEAVES. Each child is a vertical slice carrying a one- or two-sentence
  motivation (why this leaf, how it fits), a reading list (paths to read first) unless
  genuinely greenfield, and deliverables concrete enough that the implementer isn't guessing
  at shape — file paths, signatures, sketches, not a full implementation.

- TYPE EACH LEAF, AND THE TEST IS VERIFICATION. If this leaf were done wrong, would the
  plan's own goals catch it? Yes → `"type":"task"`: it carries no goals, the plan above is
  what verifies it, and it's pickable from its position the moment nothing blocks it.
  No, its result has to be checked on its own terms → `"type":"plan"`, nested where it
  sits, carrying the GOALS that check it. "Update the imports" is a task — the build
  catches it. "The migration must not lose rows" is a nested plan — the final demo won't
  prove it. Getting this wrong fails in two shapes worth recognizing: a would-be task
  filed as a plan with no goals reads `blocked` on `no_goals` and never surfaces at all,
  and a would-be plan filed as a task ships on the executor's own say-so with nobody
  checking the thing you actually cared about.

  A GOAL fuses an `outcome` (the end state this leaf delivers, stated as something true
  once it lands — "the signup endpoint persists a user and returns 201", not "build the
  signup endpoint") to its `verification` (how an agent with the artifact in front of it
  confirms that outcome holds — a command to run, a file to inspect, a test that passes —
  or explicitly human-checkable, "the user approves the copy"). "X is robust" is not a
  verification; it's a spec bug. A nested plan's goal set must be SUFFICIENT: every goal
  holding has to mean that plan's whole value landed. Goals are authored as `declared` —
  the fresh-eyes review below is what moves a goal past declared.

- WIRE ORDER WITH EDGES. Execution order lives in `blocks` edges: if leaf B cannot start
  until A lands, that is a `blocks` edge A→B. Decomposition is `child_of` leaf→plan.
  There is no motivation edge: the motivation lives in the body of the row you refined in
  place. Fast-follows and deferred ideas are filed as
  real things with `blocks`/`relates_to` edges — never titles copied into prose, which rot
  under rename.

- FILE THE WHOLE TREE IN ONE `things apply`. Parent, every child, and all edges land together
  or not at all. Write long prose in plain files, then reference those files from prose fields
  with `{ "@file": "<path>" }` so multi-line bodies need no JSON escaping. Declare a `ref` on
  each `new` and reference it from later lines. File at `status=open` (or omit status,
  its default) with goals declared but not yet approved — the fresh-eyes review below is what
  earns `ready`:

    cat > plan_body.md <<'EOF'
    Why this plan matters.

    Context an implementer needs before touching the leaves.
    EOF
    things apply --body @- <<'JSON'
    {"op":"new","ref":"$p","title":"<plan>","type":"plan","body":{"@file":"plan_body.md"},"goals":[{"outcome":"<plan outcome>","verification":"<how to confirm it>"}]}
    {"op":"new","ref":"$a","title":"<step the plan's goals already cover>","type":"task"}
    {"op":"new","ref":"$b","title":"<step needing its own check>","type":"plan","goals":[{"outcome":"<B outcome>","verification":"<walkable check>"}]}
    {"op":"link","source":"$a","target":"$p","type":"child_of"}
    {"op":"link","source":"$b","target":"$p","type":"child_of"}
    {"op":"link","source":"$a","target":"$b","type":"blocks"}
    JSON

  One apply is not just convenience for tasks — a live task must have a live plan-or-task
  `child_of` parent, and only a single transaction can create it and parent it at once.

- HAND TO FRESH EYES. Spawn a subagent to review the filed plan — never review your own plan
  in the context that wrote it. This review is where the demand actually sits: catching
  what the planner missed is comprehension work, so give it your most capable model —
  deep, in functional terms (cheap/standard/deep = the fastest small model, the default
  workhorse, the most capable). You pick it before spawning, from what your harness is
  configured for; if you can't name a configured deep model, run the review on your own
  session's model and say so. The review checklist:
  - EXECUTABILITY PER LEAF: could an agent who never saw this conversation pick up this leaf
    and ship it without a question? Motivation, reading list and deliverables all present —
    plus, on a leaf typed `plan`, walkable goals and a verification path. Durable, reachable
    context — the codebase, AGENTS.md, `things prime` — is fair game; the only failure is
    something load-bearing that lives only in this conversation or the planner's head.
  - TYPE PER LEAF: run the verification test on each one. A leaf typed `task` whose result
    the plan's own goals would NOT catch is the expensive miss — nobody checks it. A leaf
    typed `plan` with no goals is the cheap one — it reads `blocked` on `no_goals` and the
    planner notices.
  - EDGE WIRING vs BODY CLAIMS: every dependency the prose implies exists as a `blocks` edge;
    every "child" is `child_of`; no ID copied into prose where an edge belongs; no separate
    fix-row shadowing an observation that should have been refined in place.
  - WALKABLE GOALS: every goal's verification is mechanically checkable or explicitly
    human-checkable. A verification no one can walk is a blocker.
  - SIBLING-FIELD CHECK: do each leaf's type and goals still agree with its title, body, and
    deliverables? Partial updates rot one field while leaving the others stale — re-read
    them together and reconcile.
  - SETTLED-SURFACE CHECK: no user-visible choice (names, files, commands, vocabulary) left
    to the implementer.
  A structural finding is a blocker: fix it in the payload (this may mean editing a goal's
  outcome or verification — `things update <id> --body '{"goals":[{"id":"<goal-id>","outcome":"...","verification":"..."}]}'`,
  which reopens that goal for re-review — a real prose edit is what re-opens it, not
  redeclaring the whole array) before continuing. A finding you reject gets a written
  rebuttal in the plan body — never silent dismissal.

  Once the structure holds, the same fresh-eyes reviewer — immediately after the structural
  pass, not a separate spawn — walks every goal on each LEAF and stamps a verdict, nested in
  that goal's entry on the same `update`/`apply` payload:
  `things update <id> --body '{"goals":[{"id":"<goal-id>","stamp":{"verdict":"approved"}}]}'`
  when the goal is well-formed and worth committing to, or
  `things update <id> --body '{"goals":[{"id":"<goal-id>","stamp":{"verdict":"rejected","note":"..."}}]}'`
  with a note when it isn't — a rejected goal drops back to `declared` for the planner to fix
  and resubmit. An edit and its stamp can land in one call: the edit applies first (recomputing
  the goal's content digest), then the stamp binds to that new digest.

  The fresh-eyes subagent never stamps the PLAN's own goals. Those goals are the TARGET, not
  the PATH — the acceptance bar for what the human asked for — and only the human sets that
  bar. That approval happens back in the planning conversation, not inside the subagent: give
  the human a plain-english, value-oriented rundown of what the plan's goals deliver and why
  it matters, not the raw JSON. The human's yes in that conversation IS the approval. Record
  it yourself, right after they give it —
  `things update <plan-id> --body '{"goals":[{"id":"<goal-id>","stamp":{"verdict":"approved","note":"approved in conversation: <what was said>"}}]}'`
  — never wait for the human to run a stamp command themselves.

- APPROVE EVERY GOAL. There is no promotion step and no status to flip: the approval stamp
  IS the promotion. A nested plan whose goals are all stamped `approved` and fresh, with no
  open blocker and no open child, derives `ready` on its own, still at `status=open`; one
  with any goal still `declared` or `rejected` derives `blocked` (reason `goal_unapproved`).
  The plan's OWN goals gate its whole subtree: until they're approved and fresh, every
  descendant reads `blocked` (reason `ancestor_unapproved`) — tasks included, since they
  have nothing of their own to approve. So a review you never finish doesn't leave one leaf
  blocked, it leaves the whole plan unpickable.

Confirm the tree reads the way you expect — `things ready <plan-id>` should hand back the
leaves you meant to be pickable — then hand off the plan id.
