PLANNING — "I need to build xyz, what now?"

You turn an intent into a filed plan a fresh agent can execute without asking you
anything. A plan is `type=work subtype=plan` whose body inherits to every child via
child_of; the children are the executable leaves. The human surface for this whole
activity is one prompt: "let's plan it."

Planning fixes a TARGET and a FIRST PATH. The target is the `outcome` — the end state,
the value the work delivers, stated as something true of the finished world, never an
activity — plus the `conditions` that test it. The path is the decomposition into leaves
and edges: your best current route to that end state. The split is the whole point. The
target is fixed; it does not move once the plan is dispatched. The path is a hypothesis;
execution is free to reroute it as the work teaches you, and that is expected, not failure.
Changing the target is not rerouting — it is re-planning, a deliberate return to this
activity, never a thing that drifts mid-execution. Identify the value, state it as an
outcome, define the criteria that prove it, then lay down the diff that moves the world
there.

1. SHAPE FIRST. Have the design conversation before you file anything — what ships,
   what's out of scope, what's deferred, what order. If the shape is still moving,
   keep shaping; filing an under-baked design produces leaves the implementer rejects
   as ambiguous. A repo design doc, an RFC, or a rough sketch in a markdown file are
   all valid intake — fidelity doesn't matter, settledness does. If a canonical design
   doc exists, point the plan body at it instead of duplicating it.

2. SETTLE EVERY USER-VISIBLE CHOICE NOW. Names, file paths, command names, vocabulary,
   output shapes — anything a user will see is design, and it gets decided here, in the
   ticket, before dispatch. Implementer freedom covers only invisibles: internal code
   structure, private naming, the exact prose that realizes specced content. A leaf that
   says "name it whatever seems right" is a spec bug. Deferrals are legal only with a
   named trigger and owner.

3. DECOMPOSE INTO LEAVES. Each child is a vertical slice carrying:
   - a one- or two-sentence motivation (why this leaf, how it fits the plan),
   - a reading list (paths to read first) unless genuinely greenfield,
   - deliverables concrete enough that the implementer isn't guessing at shape — file
     paths, signatures, sketches; not a full implementation,
   - an `outcome`: the end state this leaf delivers — the value, stated as something true
     once it lands, not the activity of getting there ("the signup endpoint persists a user
     and returns 201", not "build the signup endpoint"). This is the target, and the gate
     that makes the leaf appear in `things ready`; without it the leaf is evidence, not
     actionable work,
   - `conditions`: the test of that outcome — numbered criteria that prove the end state
     actually landed, each one MECHANICALLY WALKABLE by an agent with the artifact in front
     of it (a command to run, a file to inspect, a test that passes) or explicitly
     human-checkable ("the user approves the copy"). "X is robust" is not walkable; it's a
     spec bug. The set must be SUFFICIENT: all conditions passing has to mean the outcome is
     delivered — if everything can be green while the value is still missing, you're testing
     the wrong things.

4. WIRE ORDER WITH EDGES. In `tree`, the TUI, and the web UI, siblings share one
   sort: subtree-max actionability (a node ranks by its most actionable
   descendant — active over planned/ready over everything else, so a plan
   surfaces by the hottest work inside it), then priority descending, then
   creation order. This is display only — `things ready` does not gate on it.
   Execution order lives in
   `blocks` edges: if leaf B cannot start until A lands, that is a `blocks` edge A→B.
   Decomposition is `child_of` leaf→plan. Motivation→implementation is `addresses`
   (plan→issue). Fast-follows and deferred ideas are filed as real things with
   `blocks`/`relates_to` edges — never titles copied into prose, which rot under rename.

5. FILE THE WHOLE TREE IN ONE `things apply`. Parent, every child, and all edges land
   together or not at all. Declare `"ref":"$h"` on each `new`, reference `$h` from later
   lines:

     things apply --body @- <<'JSON'
     {"op":"new","ref":"$p","title":"<plan>","type":"work","subtype":"plan","status":"planned","outcome":"<plan outcome>","conditions":"1. <walkable>. 2. <walkable>."}
     {"op":"new","ref":"$a","title":"<leaf A>","type":"work","status":"planned","outcome":"<A outcome>","conditions":"1. <walkable>."}
     {"op":"new","ref":"$b","title":"<leaf B>","type":"work","status":"planned","outcome":"<B outcome>"}
     {"op":"link","source":"$a","target":"$p","type":"child_of"}
     {"op":"link","source":"$b","target":"$p","type":"child_of"}
     {"op":"link","source":"$a","target":"$b","type":"blocks"}
     JSON

6. HAND TO FRESH EYES. Spawn a subagent to review the filed plan — never review your own
   plan in the context that wrote it. The review checklist:
   - EXECUTABILITY PER LEAF: could an agent who never saw this conversation pick up this
     leaf and ship it without a question? Motivation, reading list, deliverables, walkable
     conditions, and a verification path all present. Durable, reachable context — the
     codebase, AGENTS.md, `things prime` — is fair game; the only failure is something
     load-bearing that lives only in this conversation or the planner's head. If a leaf runs
     only because you remember the chat, it isn't self-contained yet. That is what this whole
     review proves out: the thinking is in the store, not in the session about to be discarded.
   - EDGE WIRING vs BODY CLAIMS: every dependency the prose implies exists as a `blocks`
     edge; every "child" is `child_of`; no ID copied into prose where an edge belongs.
   - WALKABLE CONDITIONS: every condition is mechanically checkable or explicitly
     human-checkable. A condition no one can walk is a blocker — the closing fresh-eyes
     walk would have nothing to verify against.
   - SIBLING-FIELD CHECK: does each leaf's `outcome` still agree with its title, body,
     and conditions? Partial updates rot one field while leaving the others stale —
     re-read all four together and reconcile.
   - SETTLED-SURFACE CHECK: no user-visible choice (names, files, commands, vocabulary)
     left to the implementer.
   Blockers must be fixed before dispatch. A finding you reject gets a written rebuttal
   in the plan body — never silent dismissal.

When the plan is filed and reviewed, hand off the plan id. See `things prime working` for
how an agent picks it up.
