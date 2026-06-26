import { For, Show } from "solid-js";
import styles from "./ChipGroup.module.css";

// ChipGroup is one labeled row of toggle chips — a status group or a declared
// facet. Each chip mirrors one value of a multi-value URL lens param; selected
// is the live set read from the URL, so the lit state survives a refresh.
// Renders nothing when there are no values (an undeclared or empty facet).
export function ChipGroup(props: {
  label: string;
  values: string[];
  selected: string[];
  onToggle: (value: string) => void;
}) {
  return (
    <Show when={props.values.length > 0}>
      <span class={styles.groupLabel}>{props.label}</span>
      <For each={props.values}>
        {(value) => {
          const on = () => props.selected.includes(value);
          return (
            <button
              type="button"
              classList={{ [styles.chip]: true, [styles.chipOn]: on() }}
              aria-pressed={on()}
              onClick={() => props.onToggle(value)}
            >
              {value}
            </button>
          );
        }}
      </For>
    </Show>
  );
}
