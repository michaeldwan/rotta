import { For } from "solid-js";
import styles from "./HelpOverlay.module.css";

// Key groups mirror internal/tui/keys.go's FullHelp, scoped to this read UI's
// keyboard model (the web pane has one focus, so detail-scroll bindings the TUI
// splits across panes are folded in where they apply).
const GROUPS: { title: string; keys: [string, string][] }[] = [
  {
    title: "Navigation",
    keys: [
      ["j / ↓", "down"],
      ["k / ↑", "up"],
      ["l / →", "expand"],
      ["h / ←", "collapse / ascend"],
    ],
  },
  {
    title: "Filter",
    keys: [
      ["/", "find by title"],
      ["enter", "commit find"],
      ["esc", "clear find"],
      ["a", "show done/canceled"],
    ],
  },
  {
    title: "Detail",
    keys: [["status select", "change status (detail pane)"]],
  },
  {
    title: "Global",
    keys: [["?", "show keys"]],
  },
];

export function HelpOverlay(props: { onClose: () => void }) {
  return (
    <div class={styles.backdrop} onClick={props.onClose}>
      <div class={styles.modal} onClick={(e) => e.stopPropagation()}>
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
    </div>
  );
}
