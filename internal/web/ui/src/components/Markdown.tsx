import { createMemo } from "solid-js";
import { micromark } from "micromark";
import styles from "./Markdown.module.css";

// renderMarkdown is the single conversion the Markdown component uses, exported
// so the XSS-inertness tests pin the exact call rather than re-deriving it.
// micromark runs with its defaults, which escape raw HTML (a <script> tag
// becomes inert text) and allowlist URL schemes (javascript:/vbscript:/data:
// links resolve to empty), so the rendered output carries no executable HTML.
// Never pass allowDangerousHtml or an extension that widens the URL allowlist —
// the innerHTML sink below is safe only as long as this stays at the defaults.
export function renderMarkdown(text: string): string {
  return micromark(text);
}

// Markdown renders agent-authored text as formatted HTML, matching the TUI's
// glamour rendering of bodies/comments/outcome. The conversion is memoized on
// the source text so it re-parses only when the text changes, not on unrelated
// reactive re-renders (the redraw clock tick, sibling signal updates).
export function Markdown(props: { text: string; class?: string }) {
  const className = () => (props.class ? `${styles.markdown} ${props.class}` : styles.markdown);
  const html = createMemo(() => renderMarkdown(props.text));
  return <div class={className()} innerHTML={html()} />;
}
