OPERATING — keep the local store recoverable

`things` is local-first. Sync moves rows between machines, but local backups are the
recovery path when the live SQLite file is corrupt, accidentally changed, or ahead of the
binary that needs to open it.

BACKUPS.

- `things backup create` takes a manual snapshot now. It writes a self-contained `.db`
  under `$THINGS_DIR/backups/` and prints one JSON Lines (JSONL) object with `path`, `reason`,
  `created_at`, and `size`. `THINGS_DB` and `--db` are short-term exact DB-path
  compatibility; when one is used, backups live under the DB path's parent directory.
- `things backup list` prints one JSON Lines object per backup, newest first: `path`,
  `reason`, `created_at`, and `size`.
- `things backup prune` applies retention now and prints one JSON Lines object per deleted
  backup, with `path`, `reason`, `created_at`, and `size`.

The automatic cadence is opportunistic, not a daemon: a DB-opening CLI invocation
whose newest periodic backup is older than 2h takes one before the command runs,
then prunes. `tui`, `web`, and the `backup` commands are excluded; a DB created
by that same invocation also skips the periodic snapshot.

Retention is uniform across manual, periodic, and pre-migration backups: keep every backup from the last 24h; for older backups, keep the newest backup per UTC day out to 3 days total; delete anything older.

RECOVERY WITHOUT SYNC.

Pick a backup from `things backup list`, stop anything that might hold the live DB open, then remove the live DB path and its `-wal` / `-shm` sidecar files if they exist. Copy the chosen backup `.db` to the live DB path. The `-wal` and `-shm` files are only valid for the specific main DB they were created alongside; leaving stale ones behind can corrupt the replacement on reopen. Don't use sync as the recovery path for this: sync is for replication after the local store is healthy again.
