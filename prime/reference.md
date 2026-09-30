REFERENCE — types, goals, the frontier, and claims

## Types and edges

- `note` captures something noticed but not adopted as work. It has no goals, and its
  frontier stays `open`: it is never ready.
- `task` is a step under a task or plan. It has no goals.
- `plan` is a task with goals. Its goals define what success means.

A live task must have a live task or plan as its `child_of` parent. A write that would
leave one without is refused with `task_parent_required`. File a new task and its parent
link in one `apply`, where `$ref` connects entries within that transaction:

```jsonl
{"op":"new","ref":"$p","title":"plan","type":"plan","goals":[{"outcome":"X is true","verification":"Run Y and see Z"}]}
{"op":"new","ref":"$t","title":"step","type":"task"}
{"op":"link","source":"$t","target":"$p","type":"child_of"}
```

A plan's body is inherited by its `child_of` descendants. The other edge types are
`blocks`, `supersedes`, `duplicate_of`, and `relates_to`. Comments are append-only.

## Goals

A goal goes `declared` → `approved` → `achieved`. Approve it before work starts. Stamp it
`achieved` after running its verification, or `unmet` when the verification fails or can't
be run. Editing a goal's outcome or verification returns it to `declared`.

A plan can't close until every goal is stamped `achieved`. Closing any thing requires a
`message`, and open descendants can prevent closure.

## Frontier

- `ready` — open work that can be done now.
- `blocked` — open work waiting on a goal, parent, child, or `blocks` edge.
- `reviewable` — an open plan whose goals are achieved and whose work children are
  terminal; any remaining open descendants are review work.
- `open` — an open note.
- `done` or `canceled` — the authored terminal status.

`frontier_reasons` explains why something isn't ready. Its `thing_id` names the thing or
goal to deal with:

- `open_blocker` — an unfinished `blocks` predecessor.
- `ancestor_blocker` — a blocker on a `child_of` ancestor.
- `ancestor_unapproved` — an ancestor plan has unapproved goals or no goals.
- `open_child` — a work child is still open.
- `unplanned_child` — an open child plan has no goals.
- `goal_unapproved` — this plan has a declared goal.
- `no_goals` — this plan has no goals.
- `open_descendant` — reviewable work still has an open descendant; this is a review
  agenda, not a blocker.

`ready` lists ready work that isn't claimed. With `"include_claimed":true`, it also lists
claimed work that otherwise qualifies as ready, with `claimed: true`, `session` (empty for a
claim held by token), and `claimed_at`; blocked and reviewable claims stay out. With target
ids, it searches their descendants and unfinished blockers; without, the current project. `unblocks` counts what
finishing a result would free.

## Claims

A claim marks work as in use without changing its frontier or authored data. A thing has
one claim holder at a time: claiming it while another holder has it fails with
`claim_held`. Claimed things don't appear in plain `ready`. Closing a thing clears its claim;
release an abandoned one with `release`.

{{template "claims" .}}
