import type { WorkCounts } from "../forest";
import { projectPath, type ProjectRef } from "../route";
import styles from "./Header.module.css";

// DEV_PILL is the label beside the wordmark on a vite page. It answers the two
// questions you have with several dashboards open — is this the hot-reloading UI
// or the built one, and is it real data or dev data.
//
// The first is answered by the pill existing: it renders only in a dev build, so
// a page without one is the built UI. The second is what it says, red for real.
// `unknown` is its own state rather than folding into `dev`, because a page that
// might be on real data must not read as the safe one.
// Header is the shell's top bar: the wordmark, which leads back to the project
// list, the project, the search-and-jump button, the capture button and the live
// counters. It holds no state of its own — the shell owns the forest, the route
// and the palette.
export function Header(props: {
  project: ProjectRef;
  counts: WorkCounts;
  onOpenPalette: () => void;
}) {
  return (
    <header class={styles.header}>
      <a class={styles.wordmark} href="/" title="every project">
        things
      </a>
      <a class={styles.project} href={projectPath(props.project)} title="this project's list">
        {props.project}
      </a>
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
    </header>
  );
}
