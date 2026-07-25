PLANNING — "I need to build xyz, what now?"

Planning is an interactive shaping session with the human, not autonomous filing.
Before you write a single leaf, pressure-test the objective itself: the ask the human
states is often a solution in disguise, and your job is to find the real end state,
agree on it together, and only then file. Nail the goal down here and execution runs
unattended to hit it; leave it fuzzy and every leaf becomes a guess.

THE SHAPING LOOP. Work it with the human, out loud, before filing:

1. EXCAVATE AND CHALLENGE THE GOAL. Take the stated ask and dig under it: what end
   state does it actually want to be true, and is the ask a solution the human reached
   for? Say the real outcome back in your own words and let them correct you. Challenge
   the goal as hard as you need to, but you are proposing, not deciding — a reframed
   objective is one the human ratifies, never a swap you make on your own and start
   planning against.

2. SIMULATE EXECUTION TO FIND THE FORKS. Walk through building it in your head. Every
   point where a decision would change the finished result — a name a user sees, a
   boundary of what ships, an order, a behavior — is a fork that shapes the target. List
   them for yourself — you strawman them to the human one at a time in the next step, never
   as a batch. These are what the human weighs in on; the invisible choices (internal
   structure, private naming) are yours and don't belong in this conversation. But the
   target is not yours to settle alone — state it as what you can now expect, a real
   sentence even for pure infra where nothing on the surface changes yet the target still
   does. So this step never comes up empty, and infra never concludes "no forks" and files
   its goals unseen. When you can't tell which side a decision falls on,
   surface it — the two errors aren't equal: an unnecessary question costs the human a
   moment, but a real decision you file away as "doesn't matter" ships a guess as though it
   were agreed. That is the one to avoid.

3. STRAWMAN EACH FORK TO THE HUMAN. Don't ask open questions — propose. Work one item at a
   time, never a batch: a fork, then the next; a goal, then the next. Lay out the situation
   and put the fork to the human first; only then offer a concrete recommendation with your
   reasoning — opening with the proposal inverts that order, even when the proposal is right.
   Propose one, then stop: proposing and advancing in the same turn leaves the human no
   clean place to push back. Let them accept, reject, or redirect. A menu of options with no
   pick offloads the thinking, and open prose with no options makes the human type against a
   blank — give real options to pick from with your recommendation named, so the human picks
   rather than types.

4. CONVERGE ON THE TARGET. Resolve the forks into a settled outcome and the plan's own
   goals that test it, each stated as what you can now expect. Their agreement in this
   conversation is what locks them — you file only once the target is agreed, with no
   separate sign-off staged after. If the shape is still moving, keep shaping — filing an
   under-baked design produces leaves the implementer rejects as ambiguous.

A REDIRECT IS THE HUMAN MOVING THE TARGET. The mechanics above make room for a correction;
this is what to do with one. Rebuild from it — throw out the framing it corrected; don't
defend the proposal or half-adjust to keep its shape. You still challenge the goal as hard as
step 1 asks, but that's surfacing a consideration, not digging in; once the human redirects,
extract what they meant and rebuild faithfully. The proposal was never the thing to protect —
protecting your own framing is the inversion this loop exists to prevent: the model steering
the human instead of the human shaping the target.

REFINE AN OBSERVATION IN PLACE — the default. Read the inbox first — the observations
nobody has colocated with active work — and fold in what bears on what you're shaping:
`things list --filter '{"type":["observation"],"unparented":true}'`. When the intent
you're shaping already exists as an open thing (a captured issue or idea), grow that
same row into the task or plan that addresses it: retype it, and if it becomes a plan,
add goals to it (with `"type":"plan"` in the same payload, since live goals require it)
and children under it via `child_of`. Do not spawn a sibling row for the fix and leave the
observation behind — that split is one concern modeled as two rows threaded by an edge
that buys nothing. The body carries the motivation, the goals carry the target when
there are any, and the task or plan and the observation are the same row.

Retyping the row isn't the whole job — rewrite its title and body to the shaped decision,
so the row reads correctly standalone, title/body/goals in agreement. The observation
flagged a problem; bolting goals onto that stale framing files a plan whose title and body
still describe the complaint, not the fix. Nothing load-bearing lives only in a comment:
`things tree` and `things ready` don't return comments, so a decision or a scope correction
parked there is invisible on the paths an agent surveys the plan through. Comments add
context after filing; they never carry the decision.

This holds wherever an observation is adopted as work, not just here at planning — file
a separate row only when the work covers scope the observation didn't, and say what that
difference is.

ONCE THE SHAPE HOLDS — file the plan. A plan is work with `type=plan` whose body inherits
to every child via `child_of`; the children are the executable leaves.

- SETTLE EVERY USER-VISIBLE CHOICE IN THE TICKET. The forks you resolved with the human
  get written down — names, file paths, command names, vocabulary, output shapes. A leaf
  that says "name it whatever seems right" is a spec bug. Implementer freedom covers only
  invisibles. Deferrals are legal only with a named trigger and owner. The plan carries
  its own context — everything an implementer needs is in the bodies, never behind a
  pointer to a doc in another repo the plan may not ship alongside.

- ENCODE INTENT, NOT PRESCRIPTIVE EDITS. A leaf states what to achieve and why, and lets
  the implementer and verifier locate the specifics. Name a target by its content and the
  reason it's wrong — "remove every mention of X; it reads like <the tell>" — never by a
  line number or an occurrence count: a coordinate rots the moment the file is touched,
  and a count is a false floor an agent can satisfy while leaving the work half-done. A
  file name in a reading list is a fine "start here" pointer; a line range as an edit
  target is not. This is not license to be vague — every decision and user-visible choice
  is still settled in the plan. Settle the decision; don't enumerate the location.

  A goal's verification rots the same way. Name the value the goal delivers, confirmed present in the finished work — the
  intent realized, stated so any means that shows it counts. Naming a specific artifact ("a Go test named T confirms X," a file, a function)
  pins the path: when the implementation is better done differently, the named artifact
  gets deleted or reshaped and the goal goes false though the work is sound. Naming only a
  failure to avoid ("nothing breaks") proves the work wasn't gotten wrong, not that it was
  gotten right — a check can pass by catching every regression while the value was never
  there. This isn't hypothetical: a verification here once named a Go test, and a mutation
  check later showed the test caught nothing unique, since every frontier read already
  exercised the code it covered. Deleting the redundant test was correct; it still
  falsified the goal, because the goal demanded the test exist. A good check is also
  framed so its absence couldn't slip through, but that's a trait of the check, not its
  purpose. Name the value: the target holds still, the path is free to reroute.

- MARK A GOAL `human_checkable` WHEN ONLY THE HUMAN CAN ACCEPT IT. Some goals turn on
  judgment nothing can stand in for: does it look right, does the copy land, is this the
  call we want users to see. Author those as
  `{"outcome":"...","verification":"...","human_checkable":true}`, with the verification
  written as what the human is being asked to judge rather than a command. Once approved,
  such a goal never gates the children below it and never holds its plan out of
  `reviewable` — execution builds and verifies everything around it and leaves that one
  for the human. PUT IT ON THE PLAN YOU WANT THE HUMAN ASKED ABOUT: that plan cannot close
  until they stamp it, and staying open holds its parent, so the run halts exactly there.
  On the target, the run finishes first; on a nested plan, it stops at that plan. That is
  also exactly why it must not become cover for
  deferring machine-checkable work — a goal an agent could verify, marked human_checkable,
  reaches the human as a question they should never have been asked. Everything the agent
  can verify, it verifies.

- SETTLE UNVERIFIED FACTS IN THE TURN, NOT AS A SPIKE. A plan sometimes hinges on
  something nobody has verified — does this API behave that way, does this trigger fire.
  Settle it now if the check fits inside the turn: a doc read, a look at the source, a
  throwaway python/bash check all count — do it and bake the finding into the body and
  goals. File a spike leaf only when answering would take work on the scale of the
  execution itself — building and running the real thing to find out. The bar is scope of
  the turn, not research vs experiment, and not cost. A deferred spike is a real execution
  step, not a fallback: it escalates to the human only on a negative result, so the leaf
  says what a negative finding means for the plan. That escalation is the point.

- DECOMPOSE INTO LEAVES. Each child is a vertical slice carrying a one- or two-sentence
  motivation (why this leaf, how it fits), a reading list (paths to read first) unless
  genuinely greenfield, and deliverables concrete enough that the implementer isn't
  guessing at shape — file paths, signatures, sketches, not a full implementation.

- TYPE EACH LEAF, AND THE TEST IS VERIFICATION. If this leaf were done wrong, would the
  plan's own goals catch it? Yes → `"type":"task"`: it carries no goals, the plan above
  verifies it, and it's pickable from its position the moment nothing blocks it. No, its
  result has to be checked on its own terms → `"type":"plan"`, nested where it sits,
  carrying the goals that check it. "Update the imports" is a task — the build catches it.
  "The migration must not lose rows" is a nested plan — the final demo won't prove it.
  Getting this wrong fails two ways: a would-be task filed as a plan with no goals reads
  `blocked` on `no_goals` and never surfaces, and a would-be plan filed as a task ships on
  the executor's own say-so with nobody checking the thing you cared about. A nested
  plan's goal set must be SUFFICIENT — every goal holding has to mean that plan's whole
  value landed — and its goals are authored `declared`; the fresh-eyes review below is
  what moves a goal past declared.

- WIRE ORDER WITH EDGES. Execution order lives in `blocks` edges: if leaf B cannot start
  until A lands, that is a `blocks` edge A→B. Decomposition is `child_of` leaf→plan. There
  is no motivation edge — the motivation lives in the body of the row you refined in place.
  Fast-follows and deferred ideas are filed as real things with `blocks`/`relates_to`
  edges, never titles copied into prose, which rot under rename.

- USE THE NAMES THAT ALREADY EXIST. Refer to things by the names already in the codebase
  and this tool's vocabulary; don't coin a new term for something that already has one.
  Invented jargon reads like it refers to something real, so a human hunts for a definition
  that doesn't exist and a downstream agent treats it as ground truth and propagates it.
  Reference a child by its title and let its `blocks` edges carry the order — never an
  invented ordinal like LN, Part N, or Step N, which means something only to whoever was in
  the room and misleads everyone else.

- FILE THE WHOLE TREE IN ONE `things apply`. Parent, every child, and all edges land
  together or not at all. Write long prose in plain files, then reference those files from
  prose fields with `{ "@file": "<path>" }` so multi-line bodies need no JSON escaping.
  Declare a `ref` on each `new` and reference it from later lines. File at `status=open`
  (or omit status, its default) with goals declared but not yet approved — the fresh-eyes
  review below is what earns `ready`:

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

  One apply is not just convenience — a live task must have a live plan-or-task `child_of`
  parent, and only a single transaction can create it and parent it at once.

- HAND TO FRESH EYES. Spawn a subagent to review the filed plan — never review your own
  plan in the context that wrote it. This review is where the demand sits: catching what
  the planner missed is comprehension work, so give it your most capable model. You pick it
  before spawning, from what your harness is configured for; if you can't name a configured
  deep model, run the review on your own session's model and say so. The review checklist:
  - EXECUTABILITY PER LEAF: could an agent who never saw this conversation pick up this leaf
    and ship it without a question? Motivation, reading list and deliverables all present —
    plus, on a leaf typed `plan`, walkable goals and a verification path. Durable, reachable
    context — the codebase, AGENTS.md, `things prime` — is fair game; the only failure is
    something load-bearing that lives only in this conversation or the planner's head.
  - TYPE PER LEAF: run the verification test on each one. A leaf typed `task` whose result
    the plan's own goals would NOT catch is the expensive miss — nobody checks it. A leaf
    typed `plan` with no goals is the cheap one — it reads `blocked` on `no_goals` and the
    planner notices.
  - EDGE WIRING vs BODY CLAIMS: every dependency the prose implies exists as a `blocks`
    edge; every "child" is `child_of`; no ID copied into prose where an edge belongs; no
    separate fix-row shadowing an observation that should have been refined in place, and
    any separate row that does stand apart states the scope the observation didn't cover.
  - WALKABLE GOALS: every goal's verification is mechanically checkable, or is the
    human's judgment and carries `"human_checkable":true`. A verification no one can walk
    is a blocker, and so is the mismatch either way: a goal asking for a human's eye
    without the flag stalls the run, and a goal an agent could check carrying the flag
    ships unverified work as a review question. So is one that names an
    artifact — "a Go test named T confirms X," a file, a function — instead of the value
    the goal delivers, or names only a failure to avoid ("nothing breaks") instead of the
    value present. Flag either and restate the verification as the value confirmed present.
  - FACTUAL CLAIMS AGAINST THE SOURCE: the plan's cited paths, ids, and assertions about
    shipped behavior are checked against the real thing. A plan built on a claim that has
    since changed is a defect; verify the specifics rather than stripping them out.
  - SIBLING-FIELD CHECK: do each leaf's type and goals still agree with its title, body,
    and deliverables? Partial updates rot one field while leaving the others stale — re-read
    them together and reconcile. Rewriting a refined observation's title and body to the
    decision is the author's job (REFINE AN OBSERVATION IN PLACE, above); this check
    confirms it held — it isn't where the rewrite first happens.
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
  with a note when it isn't — a rejected goal drops back to `declared` for the planner to
  fix and resubmit. An edit and its stamp can land in one call: the edit applies first
  (recomputing the goal's content digest), then the stamp binds to that new digest.

  The fresh-eyes subagent never stamps the goals of the top-level plan being shaped — the one
  plan the human owns, as distinct from the nested plan-leaves it just stamped above. Those
  goals are the acceptance bar for what the human asked for, and that bar is the human's to set.
  You reach it with them in the shaping loop, not from a rundown after filing: the goals were
  shaped there as what you can now expect, and their agreement there is what locks them. Once
  the plan is filed, record that agreement yourself —
  `things update <plan-id> --body '{"goals":[{"id":"<goal-id>","stamp":{"verdict":"approved","note":"approved in conversation: <what was said>"}}]}'`
  — never wait for the human to run a stamp command themselves, and never re-present the filed
  goals for a fresh signature they already gave. After filing, bring the human back only when a
  goal's INTENT moves, not its wording: a goal reworded without changing what it delivers is
  revised and re-stamped in one call, not a reopened review round. The content digest catches only
  wording changes, not whether the intent moved — that call is yours. Until the plan's own goals are approved and
  fresh, every descendant reads `blocked` — so goals you never lock leave the whole plan
  unpickable, not just one leaf.

CAPTURE AS YOU GO. Anything worth addressing separately — a defect you spot, an idea the
conversation throws off, a want the tool can't meet — is filed as an observation the moment
it surfaces, under the plan it emerged from when there is one, without derailing the work in
flight. A goalless `things new` defaults to an observation; that one call is the whole cost,
and the inbox is where an observation with no home waits for triage or the next planning
session to fold it in.

Confirm the tree reads the way you expect — `things ready <plan-id>` should hand back the
leaves you meant to be pickable — then hand off the id alone: a handoff is a pointer, a branch
and an id. The done message tells the story and the thing carries the context the next agent
needs; a handoff that re-narrates the ticket's context is evidence the thing itself is
defective. Two paths take it from here, and
the posture picks between them: `execute` (`things prime executing`) drives the filed plan to
done autonomously, closing each verified leaf and halting only at the plan's own review point;
`working` (`things prime working`) is interactive per-leaf pickup, one claimed leaf at a time.
Hand to `execute` when the plan is meant to run unattended, to `working` when you're driving it
leaf by leaf yourself.
