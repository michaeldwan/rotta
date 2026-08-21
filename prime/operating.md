OPERATING — keep the local store recoverable

`things` keeps its live SQLite store on this machine. Local backups are the recovery path
when that file is corrupt, accidentally changed, or ahead of the binary that needs to open
it. An installed release rejects `THINGS_DIR` combined with `THINGS_DB` or `--db`, then
resolves `THINGS_DIR`, `--db`, `THINGS_DB`, and the XDG/`~/.config/things` default in that
order; `--db` wins when both exact paths are set. It ignores `THINGS_ISOLATED_DIR`. A source
build ignores all release paths and requires `THINGS_ISOLATED_DIR`.

BACKUPS.

- `things backup create` takes a manual snapshot now. It writes a self-contained `.db`
  under `backups/` in the resolved storage directory and prints one JSON Lines (JSONL)
  object with `path`, `reason`, `created_at`, and `size`. With an exact DB path, that
  directory is the DB path's parent.
- `things backup list` prints one JSON Lines object per backup, newest first: `path`,
  `reason`, `created_at`, and `size`.
- `things backup prune` applies retention now and prints one JSON Lines object per deleted
  backup, with `path`, `reason`, `created_at`, and `size`.

The automatic cadence is opportunistic, not a daemon: a DB-opening CLI invocation
whose newest periodic backup is older than 2h takes one before the command runs,
then prunes. `tui`, `web`, and the `backup` commands are excluded; a DB created
by that same invocation also skips the periodic snapshot.

Retention is uniform across manual, periodic, and pre-migration backups: keep every backup from the last 24h; for older backups, keep the newest backup per UTC day out to 3 days total; delete anything older.

SCOPE SURVEY.

`things scope list` prints one JSON Lines object per scope represented in the store, sorted by last activity descending. It is the diagnostic used before renaming or deleting a project identity.

Each line carries:

- `scope` — the typed `kind:value` id, or `null` for the synthetic unscoped row.
- `resolved` — whether this scope is in the current cwd/project resolution.
- `counts` — live rows by status (`open`, `done`, `canceled`) plus tombstoned rows (`deleted`).
- `first_activity` / `last_activity` — the activity span across every row for the scope, in RFC3339 UTC.
- `shared_with` — symmetric pairs: each other scope that appears on the same rows, with the count of such rows.
- `crossing` — live edges where one endpoint carries this scope and the other does not; each edge is attributed to one counterpart scope on the far endpoint so multi-scope endpoints do not multiply the count through every pair. The counterpart is `null` when the far endpoint is the synthetic unscoped row.

The command succeeds even when no project resolves from the current directory; every row then has `resolved:false`.

SCOPE REPAIR.

`things scope rename <old> <new>` rewrites a stale project identity across every
row — live and tombstoned — replacing the old scope id with the new one. It treats
each row's scopes as a set: rows carrying both ids collapse to a single copy of
the survivor, and duplicate copies of either id are deduplicated. Merging into
an existing target scope is the normal behavior and needs no flag. The command
prints one JSON Lines object:

    {"from":"...","to":"...","things_rewritten":N,"merged":true|false,"backup":"<path>"}

Both arguments accept the same forms as `--project`: a typed `kind:value` id is kept
verbatim, and a bare value is normalized and classified. The old id must match at
least one row; renaming a scope to itself is an error. A backup with reason `scope`
is taken before the mutation and appears in `things backup list`.

SCOPE DELETION.

`things scope delete <id>` permanently removes a retired project identity. It
previews by default; add `--yes` to execute. The command treats each row's scopes
as a set:

- Rows whose distinct scope set is exactly the target are hard-deleted, and the
  schema's `ON DELETE CASCADE` removes their owned properties, comments, goals,
  claims, stamps, and incident edges.
- Rows that also carry another scope are kept and have the target stripped from
  their scopes array.
- Rows that are already unscoped are untouched.

The preview and a successful execution print the same shape:

    {"scope":"...","dry_run":true|false,
     "things_deleted":N,"things_kept":N,"edges_severed":N,
     "stranded_tasks":[],"backup":"<path>"}

`backup` is null in preview. `things_kept` counts rows that survive because they
carry another distinct scope. `edges_severed` counts live edges removed by the
delete. `stranded_tasks` lists any live tasks that would be left without a live
plan-or-task `child_of` parent. A confirmed run that would strand one or more tasks
refuses with `task_parent_required` and changes nothing. A safe confirmed run takes
a backup with reason `scope` first, then performs the mutation in one transaction.

The scope argument accepts the same forms as `--project`. A scope that matches no
row is an error.

RECOVERY.

Pick a backup from `things backup list`, stop anything that might hold the live DB open, then remove the live DB path and its `-wal` / `-shm` sidecar files if they exist. Copy the chosen backup `.db` to the live DB path. The `-wal` and `-shm` files are only valid for the specific main DB they were created alongside; leaving stale ones behind can corrupt the replacement on reopen.
