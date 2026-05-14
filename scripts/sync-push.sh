#!/usr/bin/env bash
# Snapshot the local things DB and push it to the origin/sync branch.
#
# Uses SQLite VACUUM INTO for a clean, consistent, WAL-merged copy, then
# builds a single root commit via git plumbing and force-pushes it.
# The sync branch is treated as transport, not history: each push
# force-replaces it with one root commit so the branch never bloats.
#
# Intended as an interim cross-machine sync until things grows native sync.

set -euo pipefail

DB="${THINGS_DB:-${XDG_CONFIG_HOME:-$HOME/.config}/things/things.db}"
REMOTE="${SYNC_REMOTE:-origin}"
BRANCH="${SYNC_BRANCH:-sync}"

if [[ ! -f "$DB" ]]; then
  echo "no DB at $DB" >&2
  exit 1
fi

SNAPSHOT="$(mktemp -t things-sync.XXXXXX.db)"
trap 'rm -f "$SNAPSHOT"' EXIT

rm -f "$SNAPSHOT"
sqlite3 "$DB" "VACUUM INTO '$SNAPSHOT'"

ROWS=$(sqlite3 "$SNAPSHOT" "SELECT COUNT(*) FROM things;")
MSG="sync: snapshot $(date -u +%Y-%m-%dT%H:%M:%SZ) from $(hostname -s) ($ROWS things)"

blob=$(git hash-object -w "$SNAPSHOT")
tree=$(printf "100644 blob %s\tthings.db\n" "$blob" | git mktree)
commit=$(git commit-tree "$tree" -m "$MSG")

git push --force "$REMOTE" "$commit:refs/heads/$BRANCH"

echo "pushed $ROWS things to $REMOTE/$BRANCH"
