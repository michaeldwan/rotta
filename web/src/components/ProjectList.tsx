import { createResource, For, Show } from "solid-js";
import { fetchProjects } from "../api";
import { projectPath } from "../route";
import type { ProjectsResponse } from "../types";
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
// linking to its dashboard. A project is a hard boundary, so this is the only
// place more than one is in view.
export function ProjectList() {
  const [projects] = createResource(fetchProjects);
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
                          <li>
                            <a
                              class={styles.project}
                              href={projectPath({ owner: group.owner, project })}
                            >
                              {project}
                            </a>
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
