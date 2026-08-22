OPERATING — keep the local store recoverable

`things` keeps its SQLite store locally. Backups recover a corrupt or accidentally changed
store, or one ahead of the binary opening it. An installed release rejects `THINGS_DIR`
combined with `THINGS_DB` or `--db`, then resolves `THINGS_DIR`, `--db`, `THINGS_DB`, and
the XDG/`~/.config/things` default in that order; `--db` wins when both exact paths are
set. It ignores `THINGS_ISOLATED_DIR`. A source build ignores release paths and requires
`THINGS_ISOLATED_DIR`.

BACKUPS.

- `things backup create` writes a self-contained manual snapshot under `backups/` in the
  resolved storage directory. With an exact DB path, this is the DB path's parent. It prints one
  JSONL object with `path`, `reason`, `created_at`, and `size`.
- `things backup list` prints one such object per backup, newest first.
- `things backup prune` applies retention and prints one such object per deleted backup.

Automatic backups are opportunistic. A DB-opening CLI invocation takes one before running
when the newest periodic backup is older than 2h, then prunes. `tui`, `web`, and `backup`
commands are excluded. An invocation that creates the DB also skips the snapshot.

Retention covers manual, periodic, and pre-migration backups: keep every backup from the
last 24h, then the newest per UTC day out to 3 days total; delete older backups.

SCOPE SURVEY.

`things scope list` prints one JSONL object per represented scope, newest activity first:

- `scope`: typed `kind:value`, or `null` for unscoped things.
- `resolved`: whether the scope is in the current cwd/project resolution.
- `counts`: live `open`, `done`, and `canceled` things, plus `deleted` tombstones.
- `first_activity` / `last_activity`: activity span across all things carrying it, in RFC3339 UTC.
- `shared_with`: each co-occurring scope and thing count, symmetrically.
- `crossing`: live edges whose other endpoint lacks this scope, attributed to one scope
  there so multi-scope endpoints don't multiply counts; that scope is `null` when unscoped.

The command works without a resolved project; every entry then has `resolved:false`.

SCOPE REPAIR.

`things scope rename <old> <new>` replaces the old scope on all live and tombstoned things.
Scopes are sets: duplicate ids and things assigned both scopes collapse to one target id.
Existing targets merge without a flag. It prints:

    {"from":"...","to":"...","things_rewritten":N,"merged":true|false,"backup":"<path>"}

Arguments use `--project` forms: typed `kind:value` stays verbatim; bare values are normalized
and classified. The old id must exist, and the ids must differ. Before changing anything,
the command takes a backup with reason `scope`, visible in `things backup list`.

SCOPE DELETION.

`things scope delete <id>` previews permanent removal; `--yes` executes it. It treats scopes
as sets. Things carrying only the target are hard-deleted, cascading their properties,
comments, goals, claims, stamps, and incident edges. Things with another scope survive
without the target. Unscoped things remain untouched.

Preview and successful execution print:

    {"scope":"...","dry_run":true|false,
     "things_deleted":N,"things_kept":N,"edges_severed":N,
     "stranded_tasks":[],"backup":"<path>"}

Preview sets `backup` to null. `things_kept` counts things surviving under another distinct
scope. `edges_severed` counts live edges removed. `stranded_tasks` lists live tasks that
would lose every live plan-or-task `child_of` parent. Execution refuses such a deletion with
`task_parent_required` and changes nothing. Otherwise it takes a `scope` backup and mutates
in one transaction. The argument uses `--project` forms; a missing scope errors.

RECOVERY.

Choose `things backup list` output and stop anything using the live DB. Remove the live DB
and any `-wal` / `-shm` sidecars if present, then copy the backup `.db` to the live path.
Sidecars belong to their original DB; retaining them can corrupt the replacement when reopened.
