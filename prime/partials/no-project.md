things tracks a project's notes, tasks, and plans. This session names no project, so the server offers only `prime`.

The harness sends the project to the server as the `X-Things-Project` header. It's
`THINGS_PROJECT` in the environment the harness starts in; else, in the session's git
repository, the `things.project` git config; else the repository name from the `origin`
remote's URL. Codex doesn't pass its environment to the integration, so there it's git
config or `origin`. A name is one or more `/`-separated segments of letters, digits, `.`,
`_` and `-`. A project is created by its first write.

When the human asks for things work here, offer to set the repo up. The name decides where
the repo's work is filed, so change nothing until they agree to one:

1. Propose the repo's directory name as the project name.
2. Run `git config things.project <name>` in the repo, which every worktree shares. Outside
   a git repository, add `THINGS_PROJECT = "<name>"` to the `[env]` table of the
   directory's `mise.toml` instead, creating the table or file if it's missing, and run
   `mise trust` on a file you created. Codex doesn't read `mise.toml`: for Codex, run
   `git init` in the directory and set the git config.
3. Tell them to start a new session. The project is read when the session connects, so
   this one keeps none.
