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

SETUP: from a clone of the things repo, `mise run dogfood` does the whole install:
`mise install` gets Go, Node.js, and Bun; then `dogfood` builds `things` into `~/bin`
and runs `things setup all` to install the claude-code, opencode, and pi plugins
globally. Package dependencies that back the web dashboard and plugins are installed
invisibly through `mise deps` when tasks run.

RE-SYNC AFTER A REBUILD: the skills are thin pointers into these `things prime` topics, so
the procedure they reach is always whatever the installed binary prints. After pulling or
rebuilding, re-run `mise run dogfood` (or just `mise run binstall` if you only need the
binary) to re-sync the installed skill files with the canonical `skills/` in the repo.

OPTIONAL — SYNC: to share a project's things across machines, configure a remote and run
`things sync`.

THE MODEL: bare `things prime` carries the full model — the two nouns, status progression,
edges, and derived fields; `MODEL.md` is the settled written reference if you want the
prose. Read prime first; the
per-activity procedure topics it indexes (`things prime <topic>`) are the boots-on-ground
how-to once the boundary resolves and `things ready` shows a frontier.
