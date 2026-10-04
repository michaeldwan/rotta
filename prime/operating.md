OPERATING — keep the local store recoverable

`things serve` serves one store directory: `--dir` when given, else `THINGS_DIR`, else
`~/.config/things`. A `things` run from a source checkout has no default store and refuses
without `--dir`. Every command below takes `--dir`. The directory holds:

- `config.json`: `owner`, `models`, `hooks`, `harness`, `summaries`.
- `projects/<project>.db`: one SQLite database per project, a `/` in its name written as `+`,
  created by the project's first write over MCP.
- `backups/<project>/`: the project's backups, named the same way.
- `server.lock`: the running server's pid and port. A second `things serve` on the directory
  exits non-zero.

BACKUPS.

A backup is a self-contained snapshot of one project's database, named
`things-<UTC time>-<reason>.db`, with reason `manual`, `periodic`, or `premigrate`.

- `things backup create [project]` snapshots the project, or every project, into
  `backups/<project>/`, then applies retention. It prints one JSON line per backup with
  `project`, `path`, `reason`, `created_at`, and `size`. It can run while `things serve` does.
- `things backup list [project]` prints one such line per backup, newest first within each
  project. It opens no database, so it works when one is corrupt.
- `things backup prune [project]` applies retention and prints one such line per deleted
  backup.

`things serve` takes the periodic backups: at start and every 10 minutes after, it backs up
each project whose newest periodic backup is older than 2h, then applies retention. A failure
at start stops the server; a failure while it runs is logged, retried at the next check, and
shown on the dashboard.

Opening a project database that existed and has migrations to run first backs it up with
reason `premigrate`. If that backup fails, the database is not migrated or served.

Retention covers every backup: keep every backup from the last 24h, then the
newest per UTC day until 3 days old; delete the rest.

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
