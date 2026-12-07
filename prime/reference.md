REFERENCE — types, goals, the frontier, and claims

## Types and edges

- `note` captures something noticed but not adopted as work. It has no goals, and its
  frontier stays `open`: it is never ready.
- `task` is a step under a task or plan. It has no goals.
- `plan` is a task with goals. Its goals define what success means.

A live task must have a live task or plan as its `child_of` parent. A write that would
leave one without is refused with `task_parent_required`. `create` with `parent` files a
thing and its `child_of` edge together. In `apply`, a `create` op's `ref` names the new
thing for later ops in the same transaction:

```jsonl
{"op":"create","ref":"$p","title":"plan","type":"plan","goals":[{"outcome":"X is true","verification":"Run Y and see Z"}]}
{"op":"create","ref":"$t","title":"step","type":"task","parent":"$p"}
```

`move` replaces a thing's `child_of` parents with one, or with `"parent":null` removes
them all. A plan's body applies to its `child_of` descendants, which read it by `show`ing
their ancestors. The other edge types, made with `link` and removed with `unlink`, are
`blocks`, `supersedes`, `duplicate_of`, and `relates_to`.

## Reading a thing

`show` returns each thing with its body, goals, comments, edges, `parent_ids`, and
`ancestor_ids`, its `child_of` ancestors nearest first. The result's `ancestors` holds each
of those ancestors once per call: its `id`, `title`, `type`, `status`, `summary`, and
`children`, each child's `id`, `title`, and `status`.

`summary` is a short TLDR of a thing's title, body, and goal outcomes, or `null` when it has
no current summary. Ancestors, edge entries, and `list`, `tree`, and `ready` rows carry it;
`show` sends a thing's own when `fields` names it.

Things imported from an older store keep their old 16-character id in the `thing_oid`
property. `list` returns open things unless a `status` filter says otherwise, so find one by
its old id with:

    list {"filter":{"properties":{"thing_oid":["<old id>"]},"status":["open","done","canceled"]}}

## Goals

A goal goes `declared` → `approved` → `achieved`. Approve goals with `approve_goals` before
work starts, or send one back with `reject_goal` and the reason. With no `goals` named,
`approve_goals` skips goals already approved or achieved, and goals rejected and not edited
since, and lists them in `skipped`; naming a goal approves it. After running a goal's
verification, mark it with `mark_goal_achieved`, or with `mark_goal_unmet` when the
verification fails or can't be run; each takes the evidence. Changing a goal's outcome or
verification with `edit_goal` returns it to `declared`. A goal tool names the plan by `id`
and the goal by `goal`, the goal's `id` as `show` returns it.

A plan can't close until every goal is achieved. `close` requires a `message`, and open
descendants can prevent closure.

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
claimed work that otherwise qualifies as ready, with `claimed: true` and its `claim`;
blocked and reviewable claims stay out. With `targets`, it searches their descendants and
unfinished blockers; without, the current project. `unblocks` counts what finishing a
result would free.

## Claims

A claim marks work as in use without changing its frontier or authored data. A thing has
one claim holder at a time: claiming it while another holder has it fails with
`claim_held`. Claimed things don't appear in plain `ready`. Closing a thing clears its claim.

{{> claims}}

A call renews every claim its token holds, not only the ids it names. `apply` takes one
`token` for the whole call; its ops take none. An expired claim stops counting at once:
the thing is back in plain `ready`, reads show it unclaimed, and another token can claim
it. Until one does, the old token's next call renews it; after, the old token gets
`claim_held` on it.

A token on a write only renews; it never looks at who holds what the write touches. A
comment, a child, or an edge on a thing someone else holds goes through and leaves their
claim alone.

`release` with the token releases only what it holds; without one, it releases the claim
whoever holds it. An abandoned claim expires on its own; `release` frees it sooner.

Reads report a live claim as `claim`: `claimed_by`, `claimed_at` (when it was first taken;
re-claiming keeps it), and `expires_at`. `show` and `ready` include it by default, `list`
and `tree` when `fields` names `claim`. `ready` given a token marks the rows that token
holds `claim.yours: true`.

`claimed_by`, like `created_by` and `updated_by`, is an object of whichever parts of the
writer are known: `user`, `host`, `agent`, `model`, and `session`. Claims taken in the same
session can share every part, so only `claim.yours` says a claim is yours.
