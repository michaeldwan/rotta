PLANNING — "I need to build xyz, what now?"

You turn an intent into a filed plan a fresh agent can execute without asking you
anything. A plan is `type=work subtype=plan` whose body inherits to every child via
child_of; the children are the executable leaves. The human surface for this whole
activity is one prompt: "let's plan it."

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
   - an `outcome`: the one-line definition of done. This is the gate that makes the leaf
     appear in `things ready`; without it the leaf is evidence, not actionable work,
   - `conditions`: numbered success constraints, each one MECHANICALLY WALKABLE by an
     agent with the artifact in front of it — a command to run, a file to inspect, a test
     that passes — or explicitly human-checkable ("the user approves the copy"). "X is
     robust" is not walkable; it's a spec bug.

4. WIRE ORDER WITH EDGES, NOT seq. `seq` is sibling sort order only; `things ready` does
   not honor it. If leaf B cannot start until A lands, that is a `blocks` edge A→B.
   Decomposition is `child_of` leaf→plan. Motivation→implementation is `addresses`
   (plan→issue). Fast-follows and deferred ideas are filed as real things with
   `blocks`/`relates_to` edges — never titles copied into prose, which rot under rename.

5. FILE THE WHOLE TREE IN ONE `things apply`. Parent, every child, and all edges land
   together or not at all. Declare `"ref":"$h"` on each `new`, reference `$h` from later
   lines:

     things apply <<'JSON'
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
     conditions, and a verification path all present.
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
