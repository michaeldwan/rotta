import type { View } from "@effect/ui";
import { type Html, Markdown, MarkdownParser } from "@effect/ui/html";

// Bodies, comments, goal text and results as Markdown: CommonMark with GFM
// tables and strikethrough, parsed by Effect UI's parser and drawn with
// `h`, so nothing reaches the page as HTML. Raw HTML in the text is never
// rendered: the parser refuses it, and the text is parsed again with each
// `<` outside code escaped, so it shows as written. Link and image URLs are
// limited to relative, http(s), mailto and tel by the parser. `R12` and
// `#12` become links to things that exist, and so does `T12`, the prefix
// ids had before the rename, which older text still uses.

type Document = Markdown.Document;

/** Each `<` outside code spans and fences escaped, and a `:` starting a line, so the text has no raw HTML or directives. */
export const escapeMarkup = (source: string): string => {
  let fence: string | undefined;
  return source
    .split("\n")
    .map((line) => {
      const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
      if (fence !== undefined) {
        if (marker !== undefined && marker[0] === fence[0] && marker.length >= fence.length)
          fence = undefined;
        return line;
      }
      if (marker !== undefined) {
        fence = marker;
        return line;
      }
      return line
        .split(/(`+[^`]*`+)/)
        .map((part, i) => (i % 2 === 1 ? part : part.replace(/</g, "\\<")))
        .join("")
        .replace(/^(\s*):/, "$1\\:");
    })
    .join("\n");
};

const parse = (source: string): Document | undefined => {
  try {
    return MarkdownParser.parseMarkdown(source, { islands: {} });
  } catch {
    return undefined;
  }
};

const cache = new Map<string, Document | null>();
const cacheSize = 400;

/**
 * The text as a document: parsed as written, else with its markup escaped,
 * else undefined (drawn as plain paragraphs). Kept per text, so a redraw
 * doesn't parse again.
 */
export const parseText = (source: string): Document | undefined => {
  const known = cache.get(source);
  if (known !== undefined) return known ?? undefined;
  const document = parse(source) ?? parse(escapeMarkup(source));
  if (cache.size >= cacheSize) cache.delete(cache.keys().next().value!);
  cache.set(source, document ?? null);
  return document;
};

/** A piece of text with its thing references split out: `R12`, `T12` or `#12` after a space, a bracket or the start. */
export const splitRefs = (
  text: string,
  exists: (id: number) => boolean,
): ReadonlyArray<string | { readonly ref: number; readonly text: string }> => {
  const parts: Array<string | { readonly ref: number; readonly text: string }> = [];
  let at = 0;
  for (const found of text.matchAll(/(^|[\s([])([RT#])(\d+)\b/g)) {
    const id = Number(found[3]);
    if (!exists(id)) continue;
    const start = found.index + found[1]!.length;
    if (start > at) parts.push(text.slice(at, start));
    parts.push({ ref: id, text: `${found[2]}${found[3]}` });
    at = start + found[2]!.length + found[3]!.length;
  }
  if (at < text.length) parts.push(text.slice(at));
  return parts;
};

export interface MarkdownOptions<M> {
  /** Whether a thing with this id exists, so its reference becomes a link. */
  readonly exists: (id: number) => boolean;
  /** Draws a reference to a thing. */
  readonly ref: (id: number, text: string) => View.Input<M>;
}

/**
 * The text drawn as Markdown, in a `div.md`. Headings sit below the page's
 * own: `#` and `##` are `h3`, deeper ones `h4`. An image is a link to it,
 * so text never loads a remote image.
 */
export const MarkdownText = <M>(h: Html.H<M>, source: string, options: MarkdownOptions<M>) => {
  const text = (value: string) =>
    splitRefs(value, options.exists).map((part) =>
      typeof part === "string" ? part : options.ref(part.ref, part.text),
    );
  const document = parseText(source);
  if (document === undefined)
    return h.div
      .class("md")
      .children(
        source
          .split(/\n{2,}/)
          .map((paragraph) => h.p.style({ whiteSpace: "pre-wrap" }).children(...text(paragraph))),
      );
  return h.div.class("md").children(
    Markdown.viewBlocks(h, document, {
      views: {
        Text: (h, node) => {
          const parts = text(node.value);
          const only = parts[0];
          return parts.length === 1 && typeof only === "string" ? only : h.span.children(...parts);
        },
        Heading: (h, node, content) =>
          node.level <= 2 ? h.h3.children(content) : h.h4.children(content),
        Image: (h, node) => h.a.attr("href", node.url).children(node.alt || node.url),
      },
    }),
  );
};
