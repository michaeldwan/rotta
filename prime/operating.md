OPERATING — keep the local store recoverable

`things serve` serves one store directory: `--dir` when given, else `THINGS_DIR`, else
`~/.config/things`. Every command below takes `--dir`. The directory holds:

- `config.json`: `owner`, `models`, `hooks`, `harness`, `summaries`.
- `directory.db`: the store's users, projects and project aliases. The store's first open
  registers the projects already in `projects/`; a project's first write registers it.
- `projects/<project>.db`: one SQLite database per project, a `/` in its name written as `+`,
  created by the project's first write over MCP.
- `backups/<project>/`: the project's backups, named the same way; `backups/@directory/`:
  `directory.db`'s; `backups/@hosted/<project>/`: the hosted rows `things push --replace`
  replaced, kept until deleted by hand.
- `server.lock`: the running server's pid and port. A second `things serve` on the directory
  exits non-zero.

ALIASES.

`things alias <project> <alias>` gives a project another name it answers to wherever a project
is named; `things unalias <alias>` removes one. Project names and aliases share one namespace
and are case-insensitive: a name or alias in any case names the same project. Each prints one JSON line with `project`, by its own name, and `alias`, and can
run while `things serve` does.

BACKUPS.

A backup is a self-contained snapshot of one project's database or `directory.db`, named
`things-<UTC time>-<reason>.db`, with reason `manual`, `periodic`, `premigrate`, or `prepull`.

- `things backup create [project]` snapshots the project, or every project and
  `directory.db`, then applies retention. It prints one JSON line per backup with
  `project`, `path`, `reason`, `created_at`, and `size`; a `directory.db` backup has
  `directory: true` in place of `project`. It can run while `things serve` does.
- `things backup list [project]` prints one such line per backup, newest first within each
  project. It opens no project database, so it works when one is corrupt.
- `things backup prune [project]` applies retention and prints one such line per deleted
  backup.

`things serve` takes the periodic backups: at start and every 10 minutes after, it backs up
each project, and `directory.db`, whose newest periodic backup is older than 2h, then applies
retention. A failure
at start stops the server; a failure while it runs is logged, retried at the next check, and
shown on the dashboard.

Opening a project database or `directory.db` that existed and has migrations to run first
backs it up with reason `premigrate`. If that backup fails, the database is not migrated or served.

Retention covers every backup but a `prepull` one: keep every backup from the last 24h, then
the newest per UTC day until 3 days old; delete the rest. A `prepull` backup holds the rows
`things pull --replace` replaced and is never deleted automatically.

RECOVERY.

Choose a backup from `things backup list <project>`. Stop `things serve`, including under a
process supervisor that would restart it: it holds every project's database open. Remove
`projects/<project>.db` and any `-wal` / `-shm` sidecars, copy the backup `.db` to
`projects/<project>.db`, then start the server. Sidecars belong to their original DB;
retaining them can corrupt the replacement when reopened.

A project database recording a migration this build of `things` doesn't have (a newer build's,
or another branch's) is refused and left unchanged; serve it with a build that has that
migration.
A database missing a migration this build has, below one it records, ran its migrations out of
order and is refused and left unchanged too; restore a backup taken before the later migration.
