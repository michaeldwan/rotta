import { Show } from "solid-js";
import type { WorkCounts } from "../forest";
import { projectPath, type ProjectRef } from "../route";
import { formatTime } from "../time";
import type { BackupStatus, Meta } from "../types";
import styles from "./Header.module.css";

// DEV_PILL is the label beside the wordmark on a vite page. It answers the two
// questions you have with several dashboards open — is this the hot-reloading UI
// or the built one, and is it real data or dev data.
//
// The first is answered by the pill existing: it renders only in a dev build, so
// a page without one is the built UI. The second is what it says, red for real.
// `unknown` is its own state rather than folding into `dev`, because a page that
// might be on real data must not read as the safe one.
const DEV_PILL = {
  live: { label: "dev ui · REAL DATA", class: "pillLive" },
  dev: { label: "dev ui · dev data", class: "pillDev" },
  unknown: { label: "dev ui · data?", class: "pillUnknown" },
} as const;

// devPill picks the pill from /api/meta's store block, or null in a production
// build. Exported so the choice is testable without rendering a header.
export function devPill(
  store: Meta["store"] | undefined,
): (typeof DEV_PILL)[keyof typeof DEV_PILL] | null {
  if (!import.meta.env.DEV) return null;
  if (!store) return DEV_PILL.unknown;
  return store.live ? DEV_PILL.live : DEV_PILL.dev;
}

// backupWarning is the header's warning about the project's periodic backups,
// from /_/status: the server's latest check of them failed, or the newest backup
// is older than twice the backup interval. null when neither, and when the
// server reports nothing for the project (a server that takes no backups).
// Exported so the choice is testable without rendering a header.
export function backupWarning(
  backup: BackupStatus | undefined,
  now: Date = new Date(),
): { label: string; title: string } | null {
  if (!backup || (backup.error === undefined && !backup.stale)) return null;
  const newest = backup.newest_backup_at
    ? `newest backup ${formatTime(backup.newest_backup_at, now)}`
    : "no backup yet";
  return {
    label: backup.error === undefined ? "backup stale" : "backup failing",
    title: backup.error === undefined ? newest : `${backup.error}\n${newest}`,
  };
}

// BackupPill is backupWarning as a pill, or nothing when there is no warning:
// in the header for the open project, and beside each project on the list at /.
export function BackupPill(props: { backup: BackupStatus | undefined }) {
  return (
    <Show when={backupWarning(props.backup)}>
      {(warning) => (
        <span class={`${styles.pill} ${styles.pillBackup}`} role="status" title={warning().title}>
          {warning().label}
        </span>
      )}
    </Show>
  );
}

// Header is the shell's top bar: the wordmark, which leads back to the project
// list, the project, the search-and-jump button, the capture button and the live
// counters. It holds no state of its own — the shell owns the forest, the route
// and the palette.
export function Header(props: {
  project: ProjectRef;
  counts: WorkCounts;
  // store is /api/meta's store block, for the dev pill. Undefined until meta
  // answers, and on any server old enough not to serve the field.
  store: Meta["store"] | undefined;
  // backup is this project's entry in /_/status, for the backup warning.
  // Undefined until it answers, and on a server that takes no backups.
  backup: BackupStatus | undefined;
  onOpenPalette: () => void;
}) {
  return (
    <header class={styles.header}>
      <a class={styles.wordmark} href="/" title="every project">
        things
      </a>
      <a class={styles.project} href={projectPath(props.project)} title="this project's list">
        {props.project.owner}/{props.project.project}
      </a>
      <Show when={devPill(props.store)}>
        {(pill) => (
          <span class={`${styles.pill} ${styles[pill().class]}`} title={props.store?.path ?? ""}>
            {pill().label}
          </span>
        )}
      </Show>
      <BackupPill backup={props.backup} />
      {/* The one way to find a single thing: this button and ⌘K open the same
          palette, and there is no inline find field. */}
      <button type="button" class={styles.search} onClick={() => props.onOpenPalette()}>
        <span class={styles.searchGlyph} aria-hidden="true">
          ⌕
        </span>
        <span class={styles.searchLabel}>Search or jump…</span>
        <span class={styles.keycap} aria-hidden="true">
          ⌘K
        </span>
      </button>
      {/* Capture has no write path yet, so it renders hatched and disabled rather
          than looking like a button that does nothing. The handoff draws an `n`
          keycap here; it is left off until the key does something. A keycap for a
          key no handler handles is an invented value like any other, and the
          hatching already says this surface is unbuilt. */}
      <button
        type="button"
        class={`${styles.capture} not-wired`}
        disabled
        aria-label="Capture — not wired up yet"
        title="capture isn't wired up yet"
      >
        <span class={styles.captureLabel}>+ Capture</span>
      </button>
      {/* Two counters, no more: what an agent is on, and what only you can move.
          They name the model's own states so they read the same as the list markers
          directly below them. */}
      <div class={styles.counters}>
        <span class={styles.claimed}>
          <span class={`${styles.dot} live-dot`} aria-hidden="true" />
          {props.counts.claimed} claimed
        </span>
        <span class={styles.reviewable}>
          <span class={styles.dot} aria-hidden="true" />
          {props.counts.reviewable} reviewable
        </span>
      </div>
    </header>
  );
}
