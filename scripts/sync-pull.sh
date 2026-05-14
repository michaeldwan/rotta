#!/usr/bin/env bash
# Pull the latest things DB snapshot from origin/sync into the local DB path.
#
# Safety: refuses to overwrite when the local DB has rows newer than the
# remote snapshot. Always saves a timestamped backup before replacing.
# Pass --force to override the staleness check (backup is still written).

set -euo pipefail

DB="${THINGS_DB:-${XDG_CONFIG_HOME:-$HOME/.config}/things/things.db}"
REMOTE="${SYNC_REMOTE:-origin}"
BRANCH="${SYNC_BRANCH:-sync}"
FORCE=0
for arg in "$@"; do
  case "$arg" in
    --force|-f) FORCE=1 ;;
    *) echo "unknown arg: $arg" >&2; exit 2 ;;
  esac
done

REMOTE_DB="$(mktemp -t things-remote.XXXXXX.db)"
trap 'rm -f "$REMOTE_DB"' EXIT

git fetch --quiet "$REMOTE" "$BRANCH"
git show "$REMOTE/$BRANCH:things.db" > "$REMOTE_DB"

remote_max="$(sqlite3 "$REMOTE_DB" "SELECT COALESCE(MAX(updated_at), '') FROM things;")"
remote_rows="$(sqlite3 "$REMOTE_DB" "SELECT COUNT(*) FROM things;")"

if [[ -f "$DB" ]]; then
  local_max="$(sqlite3 "$DB" "SELECT COALESCE(MAX(updated_at), '') FROM things;")"
  local_rows="$(sqlite3 "$DB" "SELECT COUNT(*) FROM things;")"
  echo "local:  $local_rows rows, max updated_at = ${local_max:-<empty>}"
  echo "remote: $remote_rows rows, max updated_at = ${remote_max:-<empty>}"
  # RFC3339 sorts lexically.
  if [[ "$local_max" > "$remote_max" ]]; then
    if [[ $FORCE -ne 1 ]]; then
      echo "local DB has rows newer than remote — refusing to overwrite. Pass --force to override." >&2
      exit 1
    fi
    echo "WARN: local newer than remote, --force given; proceeding anyway"
  elif [[ "$local_max" == "$remote_max" && "$local_rows" -gt "$remote_rows" ]]; then
    if [[ $FORCE -ne 1 ]]; then
      echo "local DB has more rows than remote at the same updated_at — refusing. Pass --force to override." >&2
      exit 1
    fi
  fi
  BACKUP="${DB}.bak.$(date -u +%Y%m%dT%H%M%SZ)"
  cp "$DB" "$BACKUP"
  echo "backed up local DB to $BACKUP"
else
  echo "no local DB at $DB; installing fresh"
  mkdir -p "$(dirname "$DB")"
  echo "remote: $remote_rows rows, max updated_at = ${remote_max:-<empty>}"
fi

# Clear stale WAL/SHM so the replaced DB is the only authority.
rm -f "${DB}-wal" "${DB}-shm"
mv "$REMOTE_DB" "$DB"
trap - EXIT

echo "installed remote snapshot at $DB"
