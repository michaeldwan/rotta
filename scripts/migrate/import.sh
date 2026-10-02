#!/usr/bin/env bash
# scripts/migrate/import.sh <plan-file> [backup]
# Runs `things import` for each plan line against the Go backup (a fresh
# snapshot of the live Go store when none is given), then verifies.
# THINGS_DIR (default ~/.config/things) is the target store; point it at a
# scratch dir for a dry run (the Go store is then read from $GO_STORE, default
# ~/.config/things). THINGS_BIN defaults to ~/bin/things (the TS CLI).
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
plan="${1:?usage: import.sh <plan-file> [backup]}"
dir="${THINGS_DIR:-$HOME/.config/things}"
gostore="${GO_STORE:-$HOME/.config/things}"
bin="${THINGS_BIN:-$HOME/bin/things}"
node_=(node --no-warnings)

"$bin" import --help 2>&1 | grep -q 'old id' || { echo "$bin has no TS 'import' command; run mise run dogfood from main first (or set THINGS_BIN)" >&2; exit 1; }
backup="${2:-$("${node_[@]}" "$here/snapshot.mjs" "$gostore")}"
echo "backup: $backup" >&2
"${node_[@]}" "$here/inspect.mjs" "$backup" "$plan" "$dir" >/dev/null || { echo "plan names a scope the backup doesn't have; run inspect.mjs" >&2; exit 1; }

while read -r project scopes; do
  [[ -z "$project" || "$project" == \#* ]] && continue
  args=(); for s in ${scopes%%#*}; do args+=(--scope "$s"); done
  echo "== import $project" >&2
  out="$("$bin" import --dir "$dir" "${args[@]}" "$project" "$backup")"   # not `| head`: EPIPE kills node
  printf '%s\n' "$out" | head -1
  printf '%s\n' "$out" | tail -n +2 | grep -o '^{"[a-z_]*"' | sort | uniq -c | sed 's/^/   notes: /' >&2 || true
done < "$plan"

"${node_[@]}" "$here/verify.mjs" "$backup" "$plan" "$dir"
"${node_[@]}" "$here/verify-content.mjs" "$backup" "$plan" "$dir"
