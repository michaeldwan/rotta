import { createResource, For, Show } from "solid-js";
import { fetchProjects } from "../api";
import { projectPath } from "../route";
import styles from "./ProjectList.module.css";

// ProjectList is the page at /: every project the server serves, by name, each
// linking to its dashboard and followed by the aliases it also answers to.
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
