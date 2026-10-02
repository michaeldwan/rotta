things — structured work for agents and humans.

This session names no things project, so the server offers only `prime`. The project is
`THINGS_PROJECT` in the environment the harness starts in, which the harness sends to the
server as the `X-Things-Project` header. A name is one or more `/`-separated segments of
letters, digits, `.`, `_` and `-`. A project is created by its first write.

When the human asks for things work here, offer to set the repo up. The name decides where
the repo's work is filed, so change nothing until they agree to one:

1. Propose the repo's directory name as the project name.
2. Add `THINGS_PROJECT = "<name>"` to the `[env]` table of the repo's `mise.toml`. Create
   the table or the file if it's missing, and run `mise trust` on a file you created. Set
   it under `env` in `.claude/settings.json` instead only if the human doesn't want mise.
3. Tell them to start a new session, from a shell with mise active when it's set in
   `mise.toml`. The project is read when the session connects, so this one keeps none.
