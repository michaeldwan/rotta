things — structured work for agents and humans.

## Commands

```
things new --body '{"title":"...","type":"note","body":"...","status":"open"}'
things comment <id> --body '{"body":"..."}'
things show <id>... [--fields all]
things list [--filter '{"frontier":["ready"]}']
things update <id> --body '{"title":"...","status":"done","message":"..."}'
things delete <id>
things link <source> <target> --body '{"type":"child_of"}'
things unlink <source> <target> --body '{"type":"child_of"}'
things apply --body '<op-tagged JSON Lines>'
things tree <id>... [--depth N]
things ready [<target>...] [--include-claimed]
things claim <id>...
things release <id>...
things schema [<command>]
things prime <topic>
```

`list`, `tree`, and `ready` also take `--project <id>` or `--all-projects`.
Every command except `claim`, `release`, `schema`, and `prime` takes `--fields`:
`all`, `slim`, or a comma-separated list. Every command takes `--help`. Use
`things schema <command>` for exact input and output fields.

`--body` is literal JSON, `@path`, or `@-` for stdin. A prose field may be
`{"@file":"path"}` to read the file unchanged. Input and output are JSON Lines.

## Types and status

Every thing has a type and a status of `open`, `done`, or `canceled`.

- `note` captures something noticed but not adopted as work. It has no goals and
  never appears as ready.
- `task` is a step under a task or plan. It has no goals.
- `plan` is a task with goals. Its goals define what success means.

A live task must have a live task or plan as its `child_of` parent. File a new
task and its parent in one `things apply`; `$ref` connects entries within that
transaction:

```jsonl
{"op":"new","ref":"$p","title":"plan","type":"plan","goals":[{"outcome":"X is true","verification":"Run Y and see Z"}]}
{"op":"new","ref":"$t","title":"step","type":"task"}
{"op":"link","source":"$t","target":"$p","type":"child_of"}
```

A plan's body is inherited by its `child_of` descendants. Other edge types are
`blocks`, `supersedes`, `duplicate_of`, and `relates_to`.

Comments are append-only context on a thing.

## Goals and stamps

A goal pairs an `outcome` with its `verification`. Approve it before work and
stamp it achieved after running the verification. The progression is
`declared` → `approved` → `achieved`.

Add a stamp through `things update` or `things apply`:

```json
{"goals":[{"id":"<goal-id>","stamp":{"verdict":"achieved","description":"what the verification showed"}}]}
```

Use `unmet` when verification fails or can't be run. Editing a goal's outcome or
verification returns it to `declared`. A plan can't close until every goal is
stamped `achieved`. Closing any thing requires a message, and open descendants
can prevent closure.

## Frontier

`frontier` reports where a thing stands:

- `ready` — open work that can be done now.
- `blocked` — open work waiting on a goal, parent, child, or `blocks` edge.
- `reviewable` — an open plan whose goals are achieved and work children are
  terminal; any remaining open descendants are review work.
- `done` or `canceled` — the authored terminal status.

`frontier_reasons` explains why something isn't ready. Its `thing_id` names the
thing or goal to deal with:

- `open_blocker` — an unfinished `blocks` predecessor.
- `ancestor_blocker` — a blocker on a `child_of` ancestor.
- `ancestor_unapproved` — an ancestor plan has unapproved goals or no goals.
- `open_child` — a work child is still open.
- `unplanned_child` — an open child plan has no goals.
- `goal_unapproved` — this plan has a declared goal.
- `no_goals` — this plan has no goals.
- `open_descendant` — reviewable work still has an open descendant; this is a
  review agenda, not a blocker.

`things ready` lists ready work that isn't claimed. With `--include-claimed`,
it also lists claimed work that otherwise qualifies as ready, with `claimed: true`,
`session`, and `claimed_at`. Blocked and reviewable claims stay out. With target
ids, it searches their descendants and unfinished blockers. Without ids, it
searches the current project. `unblocks` counts what finishing a result would free.

A claim marks work as in use without changing its frontier or authored data.
Only one session can claim a thing. Claimed things don't appear in plain
`things ready`. Release abandoned claims with `things release`; closing clears them.

## Projects and scopes

A scope is `git:<remote>`, `project:<name>`, or `path:<dir>`. Queries use the
union of the nearest `.things.toml` project's scope and the normalized git
origin. New things receive those scopes. `THINGS_PROJECT` replaces that
resolution with one scope. Use `--project` for one query or `--all-projects` to
remove the boundary. The context block below shows the current resolution.

## Procedures

Load the procedure for the activity with `things prime <topic>`:
`planning`, `implementing`, `executing`, `goal-verification`,
`delivery-review`, `triage`, or `operating`.
