OPERATING — keep the local store recoverable

`things` is local-first. Sync moves rows between machines, but local backups are the
recovery path when the live SQLite file is corrupt, accidentally changed, or ahead of the
binary that needs to open it.

LIVE VS. ISOLATED STORES.

Two build kinds resolve storage differently, selected at build time via the
`release` build tag (`-tags release`):

- **release** (an installed, tagged binary) resolves the live store the normal way:
  `THINGS_DIR` (default `~/.config/things`), `THINGS_DB`/`--db` for exact DB-path
  compatibility, or the default. This is the live backlog, synced to a remote — real
  work runs here.
- **non-release** (any from-source build: `go run`, a local `go build` output, a test
  binary) ignores `THINGS_DIR`/`THINGS_DB`/`--db`/the default entirely and resolves
  storage **only** from `THINGS_ISOLATED_DIR`. If it's unset, the binary refuses to
  resolve a store and errors instead of falling back to anything live. This is a
  fail-safe: an untagged binary can never silently touch the live store, so branch
  code being tested against a from-source build can't corrupt or migrate the real
  backlog by accident.

So: use an installed, release-tagged binary for real work against the live store;
point `THINGS_ISOLATED_DIR` at a throwaway or seeded directory for anything running
from source (manual experiments, scratch records, exercising a migration). A project
may wire a wrapper that sets `THINGS_ISOLATED_DIR` automatically for its from-source
entry point — check the project's own docs for that convention — but the guarantee
holds regardless: without `THINGS_ISOLATED_DIR`, a non-release binary cannot resolve
a store at all.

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
