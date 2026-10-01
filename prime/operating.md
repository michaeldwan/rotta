OPERATING — keep the local store recoverable

`things serve` serves one store directory: `--dir` when given, else `THINGS_DIR`, else
`~/.config/things`. A `things` run from a source checkout has no default store and refuses
without `--dir`. Every command below takes `--dir`. The directory holds:

- `config.json`: `owner`, `models`, `hooks`, `harness`.
- `projects/<project>.db`: one SQLite database per project, created by `things init <project>`
  or by the first MCP call to the project's URL.
- `backups/<project>/`: the project's backups.
- `server.lock`: the running server's pid and port. A second `things serve` on the directory
  exits non-zero.

BACKUPS.

A backup is a self-contained snapshot of one project's database, named
`things-<UTC time>-<reason>.db`, with reason `manual` or `periodic`.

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

Retention covers manual and periodic backups: keep every backup from the last 24h, then the
newest per UTC day until 3 days old; delete the rest.

RECOVERY.

Choose a backup from `things backup list <project>`. Stop `things serve`, including under a
process supervisor that would restart it: it holds every project's database open. Remove
`projects/<project>.db` and any `-wal` / `-shm` sidecars, copy the backup `.db` to
`projects/<project>.db`, then start the server. Sidecars belong to their original DB;
retaining them can corrupt the replacement when reopened.

A project database migrated by a newer build of `things` is refused and left unchanged; serve
it with that build or a newer one.
