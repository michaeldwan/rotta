import { onCleanup, type JSX } from "solid-js";
import styles from "./Overlay.module.css";

// Overlay is the shared modal backdrop: a fixed full-screen dim layer that
// closes on a backdrop click. The inner wrapper is display:contents (no box of
// its own, so it doesn't disturb the panel's layout) but still sits in the event
// path, so it stops a click on the panel from bubbling out and closing the
// overlay. align positions the panel — centered (help) or near the top (command
// palette). The panel and its styling are the caller's.
export function Overlay(props: {
  onClose: () => void;
  align?: "center" | "top";
  children: JSX.Element;
}) {
  // Restore focus to whatever was focused before the overlay opened, so closing
  // the palette/help returns the keyboard user to their place (a list row)
  // instead of dropping focus to <body>. Captured synchronously during
  // setup, NOT in onMount: the caller (CommandPalette) auto-focuses its input in
  // its own onMount, which Solid runs before this child's onMount — so an onMount
  // capture would record the palette input itself. At setup no child has mounted
  // or moved focus yet, so document.activeElement still holds the pre-open element.
  const restoreTo = document.activeElement;
  onCleanup(() => {
    if (restoreTo instanceof HTMLElement) restoreTo.focus();
  });

  return (
    // data-overlay marks every overlay backdrop in the document. All of them share
    // one z-index, so the last one in document order is the one on top — which is
    // how the expanded graph decides whether an Esc is its to handle (Graph.tsx).
    <div
      data-overlay=""
      classList={{ [styles.backdrop]: true, [styles.top]: props.align === "top" }}
      onClick={props.onClose}
    >
      <div class={styles.inner} onClick={(e) => e.stopPropagation()}>
        {props.children}
      </div>
    </div>
  );
}
