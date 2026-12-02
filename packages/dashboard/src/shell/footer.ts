import type { BackupStatus, Meta } from "#domain/Api";
import type { SyncState } from "#domain/Changes";
import { fullTime, timeAgo } from "#domain/Time";

// What the sidebar's footer says, as plain functions a test can call.

export interface FooterLine {
  readonly text: string;
  /** The tooltip. */
  readonly title?: string | undefined;
  /** Says something the person should act on, in the needs-you colour. */
  readonly warn?: boolean | undefined;
}

/** The sync state: "Connecting…", "Live", or "Offline · synced 5m ago" once the server stops answering. */
export const syncLine = (sync: SyncState | undefined, now: number): FooterLine => {
  if (sync === undefined || sync.connection === "connecting") return { text: "Connecting…" };
  const synced = sync.syncedAt === null ? undefined : new Date(sync.syncedAt).toISOString();
  if (sync.connection === "live")
    return {
      text: "Live",
      title: synced === undefined ? undefined : `Last change seen ${fullTime(synced)}`,
    };
  return {
    text: synced === undefined ? "Offline" : `Offline · synced ${timeAgo(synced, now)}`,
    title: sync.error === undefined ? "The server isn't answering; trying again." : sync.error,
    warn: true,
  };
};

/**
 * The project's backup: "Backed up 2h ago", "Backup stale" or "Backup
 * failing", or undefined when the server reports no backups for it.
 */
export const backupLine = (
  backup: BackupStatus | undefined,
  now: number,
): FooterLine | undefined => {
  if (backup === undefined) return undefined;
  const newest =
    backup.newest_backup_at === undefined
      ? "No backup yet"
      : `Newest backup ${fullTime(backup.newest_backup_at)}`;
  if (backup.error !== undefined)
    return { text: "Backup failing", title: `${backup.error}\n${newest}`, warn: true };
  if (backup.stale) return { text: "Backup stale", title: newest, warn: true };
  if (backup.newest_backup_at === undefined) return { text: "No backup yet", title: newest };
  return { text: `Backed up ${timeAgo(backup.newest_backup_at, now)}`, title: newest };
};

/**
 * The dev build's pill: whose data this page writes to, from api/meta's
 * store. Undefined in a production build.
 */
export const devPill = (
  dev: boolean,
  store: Meta["store"] | undefined,
): { readonly text: string; readonly live: boolean; readonly title: string } | undefined => {
  if (!dev) return undefined;
  if (store === undefined)
    return { text: "dev ui · data?", live: false, title: "The store isn't known yet" };
  return store.live
    ? { text: "dev ui · REAL DATA", live: true, title: store.path }
    : { text: "dev ui · dev data", live: false, title: store.path };
};
