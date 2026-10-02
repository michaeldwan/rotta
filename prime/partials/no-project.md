things — structured work for agents and humans.

This session names no things project, so the server offers only `prime`. To use things
here, set `THINGS_PROJECT` to the project's name in the environment the harness starts in
(a repo's `mise.toml` `[env]`, for one), then start a new session. The harness sends it to
the server as the `X-Things-Project` header. A name is one or more `/`-separated segments
of letters, digits, `.`, `_` and `-`. A project is created by its first write.
