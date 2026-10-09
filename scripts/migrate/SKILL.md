---
name: things-migrate-go-store
description: One-off. Migrate this machine's Go-based things store (~/.config/things/things.db) to the TS server, with scripted verification. Use when asked to follow scripts/migrate/SKILL.md. Delete scripts/migrate/ after the migration.
---

# Migrate a Go things store to the TS server

Temporary. Run from the **main** checkout of `things` (`git pull` first). The Go
implementation is deleted from the repo (the `go-reference` tag keeps its source);
`things import` still reads Go-store snapshots (`~/bin/things import --help`).
Scripts here are plain node 24 + SQL; the only thing they run besides node is
the installed `~/bin/things import`.
They read the Go store through a snapshot copy, never the live `things.db`.

Scripts (all print JSON lines; run with `node --no-warnings`):

- `snapshot.mjs [dir]`: copies the Go store to `<dir>/backups/things-<time>-migrate.db`, prints the path.
- `inspect.mjs <backup> [plan] [dir]`: scopes with live counts; with a plan, what each project takes, what's left behind, mistakes. Exit 1 on a scope that matches nothing.
- `import.sh <plan> [backup]`: snapshot (if no backup given), `things import` per plan line, then `verify.mjs`. `THINGS_DIR` = target store (default `~/.config/things`); `GO_STORE` = where the Go store is.
- `verify-content.mjs <backup> <plan> [dir]`: field-level check of every imported thing against the backup (type, status, timestamps, authors, tags, title, body, properties, comments, goals, stamps, edges); prose may differ only where an old id became `#N`. Exit 1 on any mismatch. `import.sh` runs it after `verify.mjs`.
- `verify.mjs <backup> <plan> [dir]`: per project, every selected old id present as `thing_oid`, type/status equal, live counts of comments, goals, stamps, properties and edges equal. Exit 1 on any difference.

A plan file has one line per new project: `<project> <scope> [<scope> ...]` (`#` comments). See `plan.example`.

## Procedure

1. **Preflight.** `git branch --show-current` is `main`; `~/.config/things/things.db` exists (else this machine has nothing to migrate: say so and stop); `node -v` is 24+. Ask the user to pause other agent sessions.
2. **Install.** The installer refuses a `~/bin/things` it didn't write, which includes the old Go binary, so first: `[ -e ~/bin/things ] && ! ~/bin/things --version >/dev/null 2>&1 && mv ~/bin/things ~/bin/things-go` (the Go CLI has no `--version`; if unsure, ask). Stop any Go server still running (`things-go web`/`serve`, port 7717), except one run by the `dev.things.serve` LaunchAgent: launchd restarts it if killed, and binstall restarts that agent onto the TS binary. If `launchctl list | grep dev.things.serve` shows it, check `~/Library/LaunchAgents/dev.things.serve.plist` runs just `~/bin/things serve`; if it passes other arguments, show the user, and after the install run `~/bin/things service install` (add `--dir` for a store other than `~/.config/things`) to replace it. Then `mise install && mise run dogfood`. It installs the TS CLI as `~/bin/things` and the Claude Code, pi and Codex integrations. Check `~/bin/things import --help` works.
   Then make sure `things serve` stays running: `launchctl list | grep dev.things.serve`; if absent, run `~/bin/things service install`, which writes and loads that LaunchAgent (it runs `~/bin/things serve` on port 7720).
3. **Inspect.** `node --no-warnings scripts/migrate/snapshot.mjs`, then `inspect.mjs <backup>`.
4. **Write the plan** (`~/things-migrate-plan`, outside the repo). Propose one project per git repo scope, named for the repo (`git:gitlab.example.com/team/widgets` -> `widgets`), related `project:`/`path:` scopes folded in where the names obviously match. Show the user the full scope list (with counts) and your proposed plan, and get an explicit answer on the grouping and names (Claude Code: `AskUserQuestion`). Do not start step 6 or 7 until they've answered. Project names are `/`-separated segments of letters, digits, `.`, `_`, `-`. Copy scope strings exactly from `inspect.mjs`.
5. **Check the plan.** `inspect.mjs <backup> <plan>`: exit 0; `unknown_scopes` empty; look at `scopes_no_project_takes`; `left_behind` (things in no project: unscoped with no scoped parent, or carrying only scopes you left out); and `taken_by_several_projects` (a thing carrying scopes of two projects is imported into both; fine, but tell the user). Show the user anything non-trivial and let them decide.
6. **Dry run.** `rm -rf /tmp/things-dry`, then `THINGS_DIR=/tmp/things-dry scripts/migrate/import.sh <plan> <backup>`. Must end `{"summary":"PASS"}` and `{"summary":"CONTENT PASS"}`. Then `rm -rf /tmp/things-dry`.
7. **Real run.** `scripts/migrate/import.sh <plan> <backup>`. Must end `PASS` and `CONTENT PASS`. Do not rerun with a newer backup unless the Go store changed; a rerun adds only new things and `verify.mjs` may then show legitimate differences.
8. **Backups and check.** `~/bin/things backup create`; `~/bin/things backup list` shows each project; `curl -s http://127.0.0.1:7720/_/status` answers (the dashboard at `/` is HTML).
9. **Point repos at projects.** Per README "Project selection and integrations": in each repo whose `origin` name isn't the project, run `git config things.project <project>`, and remove old MCP config naming the Go server. Tell the user which repos map to which project; edit them only if asked.

If `verify.mjs` reports differences, or `import` errors: stop, report the JSON lines, don't improvise fixes against the live store (imports are in one transaction, so a failed import leaves the project as it was; deleting a project db to retry is the user's call).

What stays behind: things in no plan project (see `left_behind`), and deleted things. The Go store (`things.db`) is never modified; the snapshot only adds a file in `backups/`. Rollback: move `~/bin/things` aside and `~/bin/things-go` back; the old Go binary and `things.db` are all it needs. Writes made through the new server are lost.

## After

Delete `scripts/migrate/` (and this skill) once every machine is done. Keep `~/bin/things-go` (if you moved one) and `~/.config/things/things.db` until you trust the new store.
