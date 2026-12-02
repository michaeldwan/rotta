import type { BackupStatus, ProjectsResponse, ServerStatus } from "./Api.ts";

// The store's projects as the switcher and the All projects page show them:
// /_/projects for names, aliases and counts, /_/status for their backups.

export type ProjectEntry = ProjectsResponse["projects"][number];

/**
 * The projects whose name or an alias holds `query`, ignoring case, in the
 * server's order. An empty query is every project.
 */
export const matchProjects = (
  projects: ReadonlyArray<ProjectEntry>,
  query: string,
): ReadonlyArray<ProjectEntry> => {
  const needle = query.trim().toLowerCase();
  if (needle === "") return projects;
  return projects.filter(
    ({ project, aliases }) =>
      project.toLowerCase().includes(needle) ||
      aliases.some((alias) => alias.toLowerCase().includes(needle)),
  );
};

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
