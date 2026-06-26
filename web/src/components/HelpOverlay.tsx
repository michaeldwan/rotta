import { For } from "solid-js";
import { Overlay } from "./Overlay";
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
    title: "Search & filter",
    keys: [
      ["/", "search title + body"],
      ["enter", "commit search"],
      ["esc", "clear search"],
      ["a", "show done/canceled"],
    ],
  },
  {
    title: "Detail",
    keys: [["status select", "change status (detail pane)"]],
  },
  {
    title: "Global",
    keys: [
      ["⌘K / ⌃K", "jump to id / search"],
      ["?", "show keys"],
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
