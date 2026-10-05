import { createResource, createSignal, For, onCleanup, onMount, Show } from "solid-js";
import { BACKUP_POLL_MS, fetchProjects, fetchServerStatus } from "../api";
import { projectPath } from "../route";
import type { BackupStatus } from "../types";
import { BackupPill, backupWarning } from "./Header";
import styles from "./ProjectList.module.css";

// ProjectList is the page at /: every project the server serves, by name, each
// linking to its dashboard, followed by the aliases it also answers to, and
// marked when its periodic backup is failing or stale, so trouble in a project
// you don't have open is seen. A failing or stale backup of directory.db, the
// store's directory of projects and aliases, is marked above the list. A
// project is a hard boundary, so this is the only place more than one is in
// view.
export function ProjectList() {
  const [projects] = createResource(fetchProjects);
  // Each project's and the directory's entry in /_/status. A failed read keeps the last one, as
  // the header does.
  const [backups, setBackups] = createSignal<readonly BackupStatus[]>([]);
  function pollBackups() {
    fetchServerStatus()
      .then((status) => setBackups(status.backups))
      .catch(() => undefined);
  }
  onMount(() => {
    pollBackups();
    const timer = setInterval(pollBackups, BACKUP_POLL_MS);
    onCleanup(() => clearInterval(timer));
  });
  const backupOf = (project: string) =>
    backups().find((b) => "project" in b && b.project === project);
  const directoryBackup = () => backups().find((b) => "directory" in b);
  return (
    <main class={styles.page}>
      <header class={styles.header}>
        <span class={styles.wordmark}>things</span>
      </header>
      <section class={styles.body} aria-label="projects">
        <Show when={backupWarning(directoryBackup())}>
          <p class={`${styles.item} ${styles.directory}`}>
            <span
              class={styles.directoryName}
              title="the store's directory of projects and aliases"
            >
              directory.db
            </span>
            <BackupPill backup={directoryBackup()} />
          </p>
        </Show>
        <Show when={!projects.error} fallback={<p class={styles.note}>{String(projects.error)}</p>}>
          <Show when={projects()} fallback={<p class={styles.note}>loading…</p>}>
            {(loaded) => (
              <Show
                when={loaded().projects.length > 0}
                fallback={
                  <p class={styles.note}>no projects yet — a project's first write creates it</p>
                }
              >
                <ul class={styles.projects}>
                  <For each={loaded().projects}>
                    {({ project, aliases }) => (
                      <li class={styles.item}>
                        <a class={styles.project} href={projectPath(project)}>
                          {project}
                        </a>
                        <Show when={aliases.length > 0}>
                          <span class={styles.aliases} title="aliases">
                            {aliases.join(", ")}
                          </span>
                        </Show>
                        <BackupPill backup={backupOf(project)} />
                      </li>
                    )}
                  </For>
                </ul>
              </Show>
            )}
          </Show>
        </Show>
      </section>
    </main>
  );
}
