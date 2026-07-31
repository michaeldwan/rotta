import { For } from "solid-js";
import { Overlay } from "./Overlay";
import styles from "./HelpOverlay.module.css";

// This overlay describes exactly the keys the shell handles — nothing aspirational
// and nothing left over.
const GROUPS: { title: string; keys: [string, string][] }[] = [
  {
    title: "Navigation",
    keys: [
      ["↓", "down"],
      ["↑", "up"],
      ["→", "step in to a plan's first subplan"],
      ["←", "step out to the parent plan"],
    ],
  },
  {
    title: "Detail",
    keys: [["status select", "change status (detail pane)"]],
  },
  {
    title: "Global",
    keys: [
      ["⌘K / ⌃K", "search or jump"],
      ["/", "search or jump"],
      ["?", "show keys"],
      // Listed now that a second overlay answers it: the graph's expanded view closes
      // on esc the same way this one does.
      ["esc", "close an overlay"],
    ],
  },
];

export function HelpOverlay(props: { onClose: () => void }) {
  return (
    <Overlay onClose={props.onClose}>
      <div class={styles.modal} role="dialog" aria-modal="true" aria-label="keyboard shortcuts">
        <For each={GROUPS}>
          {(group) => (
            <div class={styles.group}>
              <div class={styles.groupTitle}>{group.title}</div>
              <For each={group.keys}>
                {([key, desc]) => (
                  <div class={styles.binding}>
                    <kbd class={styles.kbd}>{key}</kbd>
                    <span class={styles.desc}>{desc}</span>
                  </div>
                )}
              </For>
            </div>
          )}
        </For>
        <div class={styles.hint}>esc or ? to close</div>
      </div>
    </Overlay>
  );
}
