import { describe, it, expect } from "vitest";
import { renderMarkdown } from "./Markdown";

// Markdown.tsx renders agent-authored text by setting innerHTML to
// renderMarkdown(text) — micromark with default options. Its XSS-inertness rests
// entirely on those defaults (raw HTML escaped, unsafe URL schemes dropped).
// These tests pin that guarantee against the exact function the component calls,
// so a future change that passes allowDangerousHtml or widens the URL allowlist
// inside renderMarkdown fails here.
describe("Markdown rendering is XSS-inert", () => {
  it("escapes a raw <script> tag to text, never an executable element", () => {
    const html = renderMarkdown("<script>alert('xss')</script>");
    expect(html).not.toContain("<script>");
    // The angle brackets are escaped, so the tag renders as visible text.
    expect(html).toContain("&lt;script&gt;");
  });

  it("escapes a raw <img onerror=...> tag instead of emitting an element", () => {
    const html = renderMarkdown('<img src=x onerror="alert(1)">');
    // No element is emitted — the tag (onerror and all) is escaped to inert text,
    // so the onerror handler can never run.
    expect(html).not.toContain("<img");
    expect(html).toContain("&lt;img");
  });

  it("drops unsafe link schemes to an empty href, never an executable scheme", () => {
    // micromark allowlists URL schemes; each unsafe scheme resolves to an empty
    // href. Covers the three schemes the component comment promises to drop.
    for (const scheme of [
      "javascript:alert(1)",
      "vbscript:msgbox(1)",
      "data:text/html,<script>1</script>",
    ]) {
      const html = renderMarkdown(`[click](${scheme})`);
      expect(html.toLowerCase()).not.toContain("javascript:");
      expect(html.toLowerCase()).not.toContain("vbscript:");
      expect(html.toLowerCase()).not.toContain("data:text/html");
      expect(html).toContain('href=""');
    }
  });

  it("keeps a safe http link href intact", () => {
    const html = renderMarkdown("[ok](https://example.com)");
    expect(html).toContain('href="https://example.com"');
  });
});
