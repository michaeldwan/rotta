import { For, Show } from "solid-js";
import type { WorkCounts } from "../forest";
import styles from "./Header.module.css";

// Header is the shell's top bar: the wordmark, the search-and-jump button, the
// capture button, the live counters, and the project selector. It holds no state
// of its own — the shell owns the forest, the route and the palette.
export function Header(props: {
  scope: string;
  scopes: string[];
  counts: WorkCounts;
  onOpenPalette: () => void;
  onSelectScope: (value: string) => void;
}) {
  return (
    <header class={styles.header}>
      <span class={styles.wordmark}>things</span>
      {/* The one way to find a single thing: this button and ⌘K open the same
          palette, and there is no inline find field. */}
      <button type="button" class={styles.search} onClick={() => props.onOpenPalette()}>
        <span class={styles.searchGlyph} aria-hidden="true">
          ⌕
        </span>
        <span class={styles.searchLabel}>Search or jump…</span>
        <span class={styles.keycap} aria-hidden="true">
          ⌘K
        </span>
      </button>
      {/* Capture has no write path yet, so it renders hatched and disabled rather
          than looking like a button that does nothing. The handoff draws an `n`
          keycap here; it is left off until the key does something. A keycap for a
          key no handler handles is an invented value like any other, and the
          hatching already says this surface is unbuilt. */}
      <button
        type="button"
        class={`${styles.capture} not-wired`}
        disabled
        aria-label="Capture — not wired up yet"
        title="capture isn't wired up yet"
      >
        <span class={styles.captureLabel}>+ Capture</span>
      </button>
      {/* Two counters, no more: what an agent is on, and what only you can move.
          They name the model's own states so they read the same as the list markers
          directly below them. */}
      <div class={styles.counters}>
        <span class={styles.claimed}>
          <span class={`${styles.dot} live-dot`} aria-hidden="true" />
          {props.counts.claimed} claimed
        </span>
        <span class={styles.reviewable}>
          <span class={styles.dot} aria-hidden="true" />
          {props.counts.reviewable} reviewable
        </span>
      </div>
      <Show when={props.scopes.length > 0}>
        <select
          class={styles.scope}
          value={props.scope}
          onChange={(e) => props.onSelectScope(e.currentTarget.value)}
          aria-label="Filter the dashboard to a project"
          title="filter the dashboard to a project"
        >
          <option value="">all projects</option>
          <For each={props.scopes}>{(s) => <option value={s}>{s}</option>}</For>
        </select>
      </Show>
    </header>
  );
}
