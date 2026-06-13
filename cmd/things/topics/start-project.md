START-PROJECT — "set things up here"

The zero-config path. `things` resolves its project boundary at query time; you rarely
configure anything.

PROJECT RESOLUTION, in order:
  1. `$THINGS_PROJECT`, if set.
  2. a `.things.toml` with `project = "..."`, walking up from cwd.
  3. the normalized git origin remote.
If none resolve, queries fail loudly — that's the signal to set one of the above, not a bug.

ZERO-CONFIG: in a repo with an origin remote you need nothing — the remote IS the project
boundary. `things prime` shows the current resolution in its context block (the `project:`
line). Run it to confirm where you are before filing.

SETUP: `things setup` installs the agent-tool plugins and the discovery skills (planning,
working, triage, start-project) that wire `things` into your harness. Run it once from a
clone of the agent-tasks repo; it installs into claude-code and opencode globally, so every
project on the machine picks them up. To override the boundary for a non-git directory or a
custom name, drop a `.things.toml` at the project root with `project = "<name>"`, or export
`$THINGS_PROJECT`.

RE-SYNC AFTER A REBUILD: the skills are thin pointers into these `things prime` topics, so
the procedure they reach is always whatever the installed binary prints. After rebuilding
the binary (`mise binstall`), re-run `mise dogfood` (= binstall + `things setup all`) to
re-sync the installed skill files with the canonical `skills/` in the repo.

OPTIONAL — SYNC: to share a project's things across machines, configure a remote and run
`things sync`. See `docs/sync.md`.

THE MODEL: bare `things prime` carries the full model — the two nouns, status progression,
edges, and derived fields. Its design rationale lives in `MODEL.md`. Read prime first; the
per-activity procedure topics it indexes (`things prime <topic>`) are the boots-on-ground
how-to once the boundary resolves and `things ready` shows a frontier.
