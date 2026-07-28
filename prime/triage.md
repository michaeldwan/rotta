TRIAGE — "what's the state of everything?"

A big backlog is noise you can't reason about. Triage shrinks it to a pile you trust and
surfaces the themes worth planning. The tool sifts; the human decides. Two outputs, not one:
a smaller, trusted backlog AND the human's own grasp of what's in it. One prompt: "let's
triage."

Triage subtracts by default. It grows the pile only where the human directs a create — never
on the agent's own initiative. Ending a pass with more rows than you started, none of them
asked for, is the opposite of the job.

THE LENS — read every item by it: what's the ask, and how would you know it was met?
Can't answer both → removal candidate.

THE WALKTHROUGH — the tool proposes, the human decides, one group at a time.

SCAN. Run the queries that already exist — no new tooling, just filters:
  - `things ready` — the small, high-value set.
  - `things list` — the whole open pile.
  - `things list --filter '{"stale":true}'` — neglected work.
  - `things list --filter '{"type":["observation"],"unparented":true}'` — the observation inbox.
  - `things list --filter '{"search":"..."}'` — scans title/body, goals' outcome/verification,
    and comments; use it to find duplicates before merging. Not `list | grep`.
  Read the actual `things show <id>` before you propose a verdict — never act on a title alone.
  Open-but-shipped and duplicates need the body, and often the code, to call.

BUILD THE QUEUE. Cluster the raw list into decision-units, each carrying a recommended verdict
and a one-line why. Group by shared cause or same terminal action so N related items become ONE
decision — "six observations all fixed by commit X — close all six?" Grouping is what lets
triage subtract without firing dozens of prompts. Order the queue so the pile clears fastest:
mechanical removals first (done, obvious duplicates), then the judgment-call removals, then the
themes. Shrink the noise before the calls that need thought; surface themes last, once the pile
is clear enough to see them.

WALK IT WITH THE HUMAN. Present one group at a time — the group, the recommendation, the why —
and let the human accept, adjust, or skip. Apply only accepted mutations, and apply them
immediately. Never `things delete` without an explicit ok — it's irreversible; cancel and close
stay queryable. NEVER fan the deciding out to a subagent: this loop is agent-to-human. Subagents
may read and survey in parallel, but they never decide and never mutate.

THE MOVES — every one is human-directed.

REMOVE — subtraction; the pile shrinks.
  - Close done. Cancel won't-ship: `things update <id> --body '{"status":"canceled","message":"..."}'`.
    Terminal status requires a message — that's "not silently."
  - Merge duplicates: cancel the loser, link it to the survivor:
    `things link <loser> <survivor> --body '{"type":"duplicate_of"}'`.
  - Sweep stale. Stale is a prompt, not a verdict: re-ask the lens, and kill only if it still
    can't answer. Old-but-alive stays.
  - Sweep unparented observations. Nothing closes an observation for you, so one whose problem
    is already fixed reads `open` forever. Fixed already? Close it `done` with a message naming
    what fixed it. Not worth doing? Cancel it with a reason.
  - DRAIN COMMENTS off shipped work: before pruning, promote any project-wide convention,
    lesson, or binding decision to its durable home — AGENTS.md, prime, a skill — via a captured
    thing. The one move you can't re-derive once the row is gone.
  - Cancel ≠ delete. Cancel keeps work you won't ship, queryable. `things delete <id>` is for
    records that shouldn't exist (test row, mistake, leaked secret) — no undo.

GROUP / MERGE on the human's say-so. Merge duplicates as above; link items the human groups
together with `relates_to`. Never on your own initiative.

CAPTURE. "That reminds me, we need X" → a quick observation or task, minimal fields.
Human-initiated, zero ceremony.

PROMOTE IN PLACE. Retype an observation to task or plan without full planning ceremony. Type it
by the shape of the work — the shape test planning runs: a step is a task, and something that could
have been asked for on its own is a plan — a rough one-line goal is fine here. It's a light
upgrade, sized to what the human needs. Retyping is what makes the item reachable from
`things ready`.

ESCALATE TO PLANNING. Only when the work wants real goal-shaping, decomposition, and review.
This is an offer the human accepts or defers — never an automatic mode-switch. Name the theme
and ask: shape it now inline, or spin up a dedicated planning pass? Planning may want a stronger
model at higher effort, and the same cheap-triage agent barreling into deep planning is the
failure to avoid. When the human takes it now, switch to `things prime planning`.

GUARDRAIL — don't decompose or design unprompted. Match the depth the human asks for: capture
and light promotion are in scope; autonomous plan-shaping is not.

REPAIR THE SURVIVORS — folded into the walk, not a separate pass.
  - Re-verify each `ready` item against the lens. A ready TASK carries no goals of its own, so
    apply the lens to the plan holding it.
  - Tighten a vague or backfilled goal: `things update <id> --body
    '{"goals":[{"id":"<goal-id>","outcome":"...","verification":"..."}]}'` — the edit recomputes
    the goal's content digest, so exactly that goal reopens for review.
  - Plan rerouted mid-flight? Re-check its live leaves still cover its goals — all children
    `done` can still miss the point.

DONE WHEN: no open duplicate is unlinked, every `ready` objective was re-checked with the human,
the pile is smaller or unchanged (grown only by human-directed capture or promote), and the
themes worth planning are named with their handoff offered. End on the one or two decisions the
human still owns — not a row dump.
