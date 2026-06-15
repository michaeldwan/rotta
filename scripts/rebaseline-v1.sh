#!/usr/bin/env bash
#
# rebaseline-v1.sh — one-time re-baseline of the authoritative machine's local
# DB to schema version 1 after the migration squash (001_init.sql).
#
# WHY THIS IS NEEDED
#   The migration runner never downgrades: a live DB at PRAGMA user_version = 19
#   opened against the squashed schema stays at 19 (the runner no-ops when
#   user_version >= migration count). The squashed init is byte-identical to what
#   001..019 produced (proven by internal/db/schema_test.go), so the DATA is
#   already correct — only the version integer is stale, plus the vestigial
#   `meta` table the squash dropped. The codec sources the wire version from
#   PRAGMA user_version, so a stale local 19 would refuse to sync with a freshly
#   cloned peer. This re-stamps local to 1.
#
#   Re-stamping to 1 (not the current count) is deliberate: it marks the squashed
#   init as applied and leaves the post-squash delta migrations PENDING, so the
#   next `things` open runs them on this DB. Currently that is 002 (edges.created_at
#   TEXT -> INTEGER, repairing the corrupted edge timestamps), landing the DB at
#   version 2. Any future delta works the same way.
#
# ZERO-LOSS, but DESTRUCTIVE and OUTWARD-FACING. Run deliberately:
#   1. This machine is authoritative and already holds the second machine's data
#      (it synced in), so re-cloning the second machine afterward loses nothing.
#   2. This script re-baselines ONLY the local DB. The remote reset and the
#      second-machine re-clone are manual steps printed at the end — each is an
#      outward action you take on purpose, not something this script fires for you.
#
# Order: run this AFTER the generic-codec leaf lands (that is when user_version
# actually drives the wire version). Back up is automatic; the script no-ops if
# the DB is already at version 1.

set -euo pipefail

THINGS_DB="${THINGS_DB:-$HOME/.config/things/things.db}"

if [[ ! -f "$THINGS_DB" ]]; then
  echo "error: DB not found at $THINGS_DB (set THINGS_DB to override)" >&2
  exit 1
fi

if ! command -v sqlite3 >/dev/null 2>&1; then
  echo "error: sqlite3 CLI is required" >&2
  exit 1
fi

# The only DB that needs re-stamping is one still on the PRE-SQUASH lineage
# (user_version = 19, the old migration count). A DB already on the squashed
# lineage (1, or 2 after the edges delta applies) must be left alone — re-stamping
# it back to 1 would re-run delta 002 and overwrite real edge created_at values
# with updated_at. SQUASHED_CEILING is today's baseline; this is a one-time
# transition tool, safe to delete once both machines are migrated.
SQUASHED_CEILING=2
version="$(sqlite3 "$THINGS_DB" 'PRAGMA user_version;')"
if [[ "$version" -le "$SQUASHED_CEILING" ]]; then
  echo "DB at $THINGS_DB is already on the squashed lineage (user_version=$version) — nothing to do."
  exit 0
fi

if [[ "${CONFIRM:-}" != "1" ]]; then
  echo "About to re-baseline $THINGS_DB (currently user_version=$version) to version 1," >&2
  echo "after which the next 'things' run applies the post-squash deltas (the edges fix)." >&2
  echo "Re-run with CONFIRM=1 to proceed." >&2
  exit 1
fi

backup="${THINGS_DB}.bak.$(date +%Y%m%d%H%M%S)"
cp "$THINGS_DB" "$backup"
echo "backed up to $backup"

# Drop the vestigial meta table (gone from the squashed schema) and reset the
# version. The data already matches the v1 schema, so no rebuild is needed.
sqlite3 "$THINGS_DB" <<'SQL'
DROP TABLE IF EXISTS meta;
PRAGMA user_version = 1;
SQL

echo "re-baselined $THINGS_DB to user_version=$(sqlite3 "$THINGS_DB" 'PRAGMA user_version;')"
echo
echo "NEXT (manual, outward-facing):"
echo "  1. Publish the re-baselined DB as a fresh remote root. This opens the DB,"
echo "     which applies the pending delta(s) — the edges.created_at fix — landing"
echo "     it at the current version, then force-pushes it:"
echo "       things sync run --reset-remote"
echo "  2. On the SECOND machine: discard its local DB and re-pull:"
echo "       rm <its THINGS_DB> && things sync run   # re-clones from the new root"
