TRIAGE — "what's the state of everything?"

A big backlog is noise you can't reason about, so planning stalls. Triage reorients you
around the signals in it so planning can begin: GC the pile to something you trust,
surface the themes worth planning. It doesn't set direction — it clears the space to set
it. One prompt: "let's triage."

Two modes: GC alone, or GC then plan — when a project is forming from vague themes and
you want the pile sharp first.

GUARDRAILS — don't slide into planning:
  - Surfacing, not deciding. If you're writing a goal's `outcome` or `verification`, or
    settling a fix, you've crossed into planning — stop.
  - If the human picks a theme to plan, say "this is planning now" and switch to `things
    prime planning`.

THE LENS — read every item by it: what's the objective (the value of the work) and how
would you verify it? Can't answer both → removal candidate.

Before filing or merging, check what exists: `things list --filter '{"search":"..."}'` —
scans title/body, goals' outcome/verification, and comments. Not `list | grep`.

THREE JOBS:

REMOVE JUNK — subtraction; the pile shrinks. Zero is the perfect backlog. Cut
aggressively, but never silently, never by age alone.
  - Close done, cancel won't-ship: `things update <id> --body
    '{"status":"canceled","message":"..."}'`. Terminal status requires a message — that's
    "not silently."
  - Duplicates: cancel the loser, link it to the survivor: `things link <loser> <survivor>
    --body '{"type":"duplicate_of"}'`.
  - Long-untouched is a prompt, not a verdict: re-ask the lens; kill only if it still can't
    answer. No staleness affordance yet — judge age off `updated_at`; old-but-alive stays.
  - DRAIN COMMENTS off shipped work: promote any project-wide one — a convention,
    lesson, or binding decision — to its durable home (AGENTS.md, prime, a skill) via a
    ticket BEFORE pruning. The one move you can't re-derive.
  - Cancel ≠ delete. Cancel: work you won't ship, kept queryable. `things delete <id>`:
    records that shouldn't exist (test row, mistake, leaked secret) — tombstones the thing
    and its rows, with no undo.
  - SWEEP RESOLVED EVIDENCE. An observation stays open until someone closes it —
    nothing closes it for you. So an observation whose problem is already fixed will sit
    there reading `observed` forever. That's the sweep: for each one, decide. Fixed
    already? Cancel it with a message saying what fixed it (a goalless observation can't
    close `done` — link `supersedes` from the work that fixed it if that helps the trail).
    Not worth doing? Cancel it with a reason. Still real? Upgrade it in place — expand the
    body and give it a goal, which is what makes it reachable from `things ready`.

SURFACE THE SIGNAL — the point: reorient around what matters. Tickets circling one problem
from different angles aren't a menu — they're one problem; understand what they jointly
point at, don't fix A or B.
  - Lightest surface: name the maybe-related items and ask whether to plan them as one.
  - To record a grouping: an `observed` umbrella whose body states the shared objective and
    verification, angles linked by `relates_to`:
      things new --body '{"title":"THEME: ...","status":"observed","body":"objective ... / verification ..."}'
      things link <umbrella> <angle> --body '{"type":"relates_to"}'
    Leave it with no declared goal — declaring one is planning. Surface the candidate,
    don't commit it. Observations may stay observed.

MAKE THE REST TRUSTWORTHY — repair, not removal; survivors get truer.
  - Re-verify each `ready` item against the lens — done ones exit via REMOVE, rotted ones
    get fixed here.
  - Tighten a vague or backfilled goal: `things update <id> --body
    '{"goals":[{"id":"<goal-id>","outcome":"...","verification":"..."}]}'` — the edit
    recomputes its content digest, making the standing stamp stale so exactly that goal
    reopens for re-review.
  - Plan rerouted mid-flight? Re-check its live leaves still cover its goals — all
    children `done` can still miss the point. If not, file the gap or re-plan.

THE SWEEP — order is where to look, not what to decide:
  1. `things ready` first — small, high-value. Re-verify each.
  2. Then `things list` — remove junk, then surface themes.
Done when no open duplicate is unlinked, every `ready` objective is re-checked, and themes
are named or asked. End with the themes and the one or two decisions you need — not a row
dump. A theme ready to become work → `things prime planning`.
