import type { ActiveClaim, BackupStatus, ProjectsResponse, ServerStatus } from "./Api.ts";
import { staleAfterMs } from "./Thing.ts";

// The store's projects as the switcher and the All projects page show them:
// /_/projects for names, aliases, counts, live claims and focus plan;
// /_/status for their backups.

export type ProjectEntry = ProjectsResponse["projects"][number];

export type ProjectSort = "active" | "name";

/** A live claim paired with the project it belongs to, for the home page's Running now strip. */
export interface RunningClaim {
  readonly project: string;
  readonly claim: ActiveClaim;
}

/** Whether any agent currently holds a live claim in this project. */
export const isLiveProject = (entry: ProjectEntry): boolean => (entry.counts?.claimed ?? 0) > 0;

/**
 * Whether a project has readable counts, no live claims, and hasn't moved for
 * two weeks (or has no recorded activity yet). An unreadable database (`counts`
 * omitted) is kept out of Quiet so its error stays prominent.
 */
export const isQuietProject = (entry: ProjectEntry, now: number): boolean => {
  if (entry.counts === undefined || isLiveProject(entry)) return false;
  if (entry.updated_at === undefined) return true;
  const at = Date.parse(entry.updated_at);
  return Number.isNaN(at) || now - at > staleAfterMs;
};

const byActivity = (a: ProjectEntry, b: ProjectEntry): number => {
  const liveDiff = Number(isLiveProject(b)) - Number(isLiveProject(a));
  if (liveDiff !== 0) return liveDiff;
  const atA = a.updated_at ?? "";
  const atB = b.updated_at ?? "";
  if (atA !== atB) return atA < atB ? 1 : -1;
  return a.project.localeCompare(b.project);
};

const byName = (a: ProjectEntry, b: ProjectEntry): number => a.project.localeCompare(b.project);

/**
 * Projects ordered for scanning:
 * - `active` (default): live claims first, then most recently active, then name.
 * - `name`: alphabetical by project name.
 */
export const sortProjects = (
  projects: ReadonlyArray<ProjectEntry>,
  sort: ProjectSort = "active",
): ReadonlyArray<ProjectEntry> => projects.toSorted(sort === "name" ? byName : byActivity);

/**
 * The projects whose name or an alias holds `query`, ignoring case.
 * An empty query returns every project in the chosen sort order (`active` by default).
 * A typed query honors `name` when selected, or ranks prefix matches on the
 * project name first and breaks ties by activity.
 */
export const matchProjects = (
  projects: ReadonlyArray<ProjectEntry>,
  query: string,
  sort: ProjectSort = "active",
): ReadonlyArray<ProjectEntry> => {
  const needle = query.trim().toLowerCase();
  if (needle === "") return sortProjects(projects, sort);
  const filtered = projects.filter(
    ({ project, aliases }) =>
      project.toLowerCase().includes(needle) ||
      aliases.some((alias) => alias.toLowerCase().includes(needle)),
  );
  if (sort === "name") return filtered.toSorted(byName);
  return filtered.toSorted((a, b) => {
    const aPrefix = a.project.toLowerCase().startsWith(needle) ? 0 : 1;
    const bPrefix = b.project.toLowerCase().startsWith(needle) ? 0 : 1;
    return aPrefix - bPrefix || byActivity(a, b);
  });
};

/** Up to `limit` live claims across every project, newest claim first. */
export const runningClaims = (
  projects: ReadonlyArray<ProjectEntry>,
  limit = 8,
): ReadonlyArray<RunningClaim> =>
  projects
    .flatMap((entry) =>
      (entry.active_claims ?? []).map((claim): RunningClaim => ({ project: entry.project, claim })),
    )
    .toSorted((a, b) =>
      a.claim.claimed_at < b.claim.claimed_at
        ? 1
        : a.claim.claimed_at > b.claim.claimed_at
          ? -1
          : a.project.localeCompare(b.project) || a.claim.id - b.claim.id,
    )
    .slice(0, limit);

/** A project's backups as /_/status reports them, or undefined when the host keeps none for it. */
export const projectBackup = (
  status: ServerStatus | undefined,
  project: string,
): BackupStatus | undefined =>
  status?.backups.find((backup) => "project" in backup && backup.project === project);

/** The directory's backups, which hold the projects and their aliases. */
export const directoryBackup = (status: ServerStatus | undefined): BackupStatus | undefined =>
  status?.backups.find((backup) => "directory" in backup);

/** Whether a backup needs the person: it is stale, or the check failed. */
export const backupNeedsYou = (backup: BackupStatus | undefined): boolean =>
  backup !== undefined && (backup.stale || backup.error !== undefined);
