import { createResource, createSignal, For, onCleanup, onMount, Show } from "solid-js";
import { BACKUP_POLL_MS, fetchProjects, fetchServerStatus } from "../api";
import { projectPath } from "../route";
import type { BackupStatus, ProjectsResponse } from "../types";
import { BackupPill } from "./Header";
import styles from "./ProjectList.module.css";

// ownersOf groups the server's projects under their owners, keeping the order the
// server gave (sorted by name). Exported so the grouping is testable without a
// fetch.
export function ownersOf(
  projects: ProjectsResponse["projects"],
): { owner: string; projects: string[] }[] {
  const byOwner = new Map<string, string[]>();
  for (const { owner, project } of projects) {
    const list = byOwner.get(owner) ?? [];
    list.push(project);
    byOwner.set(owner, list);
  }
  return [...byOwner].map(([owner, names]) => ({ owner, projects: names }));
}

// ProjectList is the page at /: every project the server serves, by owner, each
// linking to its dashboard and marked when its periodic backup is failing or
// stale, so trouble in a project you don't have open is seen. A project is a
// hard boundary, so this is the only place more than one is in view.
export function ProjectList() {
  const [projects] = createResource(fetchProjects);
  // Each project's entry in /_/status, which names projects without an owner:
  // one server serves one owner. A failed read keeps the last one, as the
  // header does.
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
  const backupOf = (project: string) => backups().find((b) => b.project === project);
  return (
    <main class={styles.page}>
      <header class={styles.header}>
        <span class={styles.wordmark}>things</span>
      </header>
      <section class={styles.body} aria-label="projects">
        <Show when={!projects.error} fallback={<p class={styles.note}>{String(projects.error)}</p>}>
          <Show when={projects()} fallback={<p class={styles.note}>loading…</p>}>
            {(loaded) => (
              <For
                each={ownersOf(loaded().projects)}
                fallback={
                  <p class={styles.note}>
                    no projects yet — <code>things init &lt;project&gt;</code> creates one
                  </p>
                }
              >
                {(group) => (
                  <div class={styles.owner}>
                    <h2 class={styles.ownerName}>{group.owner}</h2>
                    <ul class={styles.projects}>
                      <For each={group.projects}>
                        {(project) => (
                          <li class={styles.item}>
                            <a
                              class={styles.project}
                              href={projectPath({ owner: group.owner, project })}
                            >
                              {project}
                            </a>
                            <BackupPill backup={backupOf(project)} />
                          </li>
                        )}
                      </For>
                    </ul>
                  </div>
                )}
              </For>
            )}
          </Show>
        </Show>
      </section>
    </main>
  );
}
