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

4. CONVERGE ON THE TARGET. Resolve the forks into a settled outcome and the conditions that
   test it. File only once the target is agreed. If the shape is still moving, keep shaping —
   filing an under-baked design produces leaves the implementer rejects as ambiguous.

THE TARGET vs THE PATH. What you're converging on is the TARGET: the `outcome` — the end
state, the value the work delivers, stated as something true of the finished world, never
an activity — plus the `conditions` that test it. The PATH is the decomposition into leaves
and edges: your best current route there. The target holds still, the path is free to
reroute. Execution reroutes the path as the work teaches it, and that is expected, not
failure. Changing the target is not rerouting — it is re-planning, a deliberate return to
this conversation. Identify the value, define the outcome, diff the world.

ONCE THE SHAPE HOLDS — file the plan. A plan is `type=work subtype=plan` whose body inherits
to every child via child_of; the children are the executable leaves.

- SETTLE EVERY USER-VISIBLE CHOICE IN THE TICKET. The forks you resolved with the human get
  written down — names, file paths, command names, vocabulary, output shapes. A leaf that
  says "name it whatever seems right" is a spec bug. Implementer freedom covers only
  invisibles. Deferrals are legal only with a named trigger and owner.

- DECOMPOSE INTO LEAVES. Each child is a vertical slice carrying: a one- or two-sentence
  motivation (why this leaf, how it fits); a reading list (paths to read first) unless
  genuinely greenfield; deliverables concrete enough that the implementer isn't guessing at
  shape — file paths, signatures, sketches, not a full implementation; an `outcome` (the end
  state this leaf delivers, stated as something true once it lands — "the signup endpoint
  persists a user and returns 201", not "build the signup endpoint"); and `conditions` — the
  test of that outcome, numbered criteria each MECHANICALLY WALKABLE by an agent with the
  artifact in front of it (a command to run, a file to inspect, a test that passes) or
  explicitly human-checkable ("the user approves the copy"). "X is robust" is not walkable;
  it's a spec bug. The set must be SUFFICIENT: all conditions passing has to mean the outcome
  is delivered. The tool gates both: a thing can't enter planned/active/submitted without a
  non-empty outcome AND non-empty conditions — the transition is rejected naming whichever is
  missing. observed stays free (evidence declares neither); done/canceled are ungated. Legacy
  rows that already violate this gate can still receive unrelated edits; touching status,
  outcome, or conditions rechecks the gate. So every leaf you file at planned carries both,
  and the observed→planned step is where you declare them.

- WIRE ORDER WITH EDGES. Execution order lives in `blocks` edges: if leaf B cannot start
  until A lands, that is a `blocks` edge A→B. Decomposition is `child_of` leaf→plan.
  Motivation→implementation is `addresses` (plan→issue). Fast-follows and deferred ideas are
  filed as real things with `blocks`/`relates_to` edges — never titles copied into prose,
  which rot under rename.

- FILE THE WHOLE TREE IN ONE `things apply`. Parent, every child, and all edges land together
  or not at all. Write long prose in plain files, then reference those files from prose fields
  with `{ "@file": "<path>" }` so multi-line bodies need no JSON escaping. Declare a `ref` on
  each `new` and reference it from later lines:

    cat > plan_body.md <<'EOF'
    Why this plan matters.

    Context an implementer needs before touching the leaves.
    EOF
    things apply --body @- <<'JSON'
    {"op":"new","ref":"$p","title":"<plan>","type":"work","subtype":"plan","status":"planned","body":{"@file":"plan_body.md"},"outcome":"<plan outcome>","conditions":"1. <walkable>. 2. <walkable>."}
    {"op":"new","ref":"$a","title":"<leaf A>","type":"work","status":"planned","outcome":"<A outcome>","conditions":"1. <walkable>."}
    {"op":"new","ref":"$b","title":"<leaf B>","type":"work","status":"planned","outcome":"<B outcome>","conditions":"1. <walkable>."}
    {"op":"link","source":"$a","target":"$p","type":"child_of"}
    {"op":"link","source":"$b","target":"$p","type":"child_of"}
    {"op":"link","source":"$a","target":"$b","type":"blocks"}
    JSON

- HAND TO FRESH EYES. Spawn a subagent to review the filed plan — never review your own plan
  in the context that wrote it. Spawn it on the **deep** tier (cheap/standard/deep — the
  fastest small model, the default workhorse, the most capable): plan comprehension
  benefits most from a capable model, so this blind review gets the most capable tier.
  Set the model explicitly on the spawn call; never let it inherit this session's model.
  If your harness has no per-spawn model lever, run the
  review in the orchestrator's own session on the deep tier instead and say explicitly
  that you're doing so. The review checklist:
  - EXECUTABILITY PER LEAF: could an agent who never saw this conversation pick up this leaf
    and ship it without a question? Motivation, reading list, deliverables, walkable
    conditions, and a verification path all present. Durable, reachable context — the
    codebase, AGENTS.md, `things prime` — is fair game; the only failure is something
    load-bearing that lives only in this conversation or the planner's head.
  - EDGE WIRING vs BODY CLAIMS: every dependency the prose implies exists as a `blocks` edge;
    every "child" is `child_of`; no ID copied into prose where an edge belongs.
  - WALKABLE CONDITIONS: every condition is mechanically checkable or explicitly
    human-checkable. A condition no one can walk is a blocker.
  - SIBLING-FIELD CHECK: does each leaf's `outcome` still agree with its title, body, and
    conditions? Partial updates rot one field while leaving the others stale — re-read all
    four together and reconcile.
  - SETTLED-SURFACE CHECK: no user-visible choice (names, files, commands, vocabulary) left
    to the implementer.
  Blockers must be fixed before dispatch. A finding you reject gets a written rebuttal in the
  plan body — never silent dismissal.

When the plan is filed and reviewed, hand off the plan id.
