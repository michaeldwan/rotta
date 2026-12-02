import type { Html } from "@effect/ui/html";
import type { ThingState } from "#domain/Thing";

// The status glyph a row, an outline line, a palette result and a graph node
// draw before a title, one per state, the same everywhere: a ringed dot
// (needs review), a ring (ready), a pulsing dot (claimed), a dashed ring
// (blocked), a page (note), a filled check (done) and a crossed ring
// (canceled). Only the three state colours are coloured, and only for their
// state. Each is `aria-hidden`: the state's word goes beside it.

const colors: Readonly<Record<ThingState, string>> = {
  reviewable: "var(--you)",
  ready: "var(--ready)",
  claimed: "var(--agent)",
  blocked: "var(--ink3)",
  note: "var(--ink3)",
  done: "var(--ink2)",
  canceled: "var(--ink3)",
};

const circle = <M>(h: Html.H<M>, attrs: Record<string, string>) => h.circle.attrs(attrs);

/** The glyph for a state, `size` pixels square (14 by default). */
export const StatusGlyph = <M>(h: Html.H<M>, state: ThingState, size = 14) => {
  const s = size;
  const c = s / 2;
  const color = colors[state];
  if (state === "claimed")
    return h.span
      .class("glyph", "pulse")
      .attr("aria-hidden", "true")
      .style({ width: `${s - 4}px`, height: `${s - 4}px`, margin: "2px", background: color });
  const svg = h.svg.class("glyph").attrs({
    width: String(s),
    height: String(s),
    viewBox: `0 0 ${s} ${s}`,
    "aria-hidden": "true",
  });
  const ring = (extra: Record<string, string> = {}) =>
    circle(h, {
      cx: String(c),
      cy: String(c),
      r: String(c - 1.5),
      fill: "none",
      stroke: color,
      "stroke-width": "1.6",
      ...extra,
    });
  switch (state) {
    case "reviewable":
      return svg.children(
        ring(),
        circle(h, { cx: String(c), cy: String(c), r: String(c - 4), fill: color }),
      );
    case "ready":
      return svg.children(ring());
    case "blocked":
      return svg.children(ring({ "stroke-dasharray": "2.2 2.2" }));
    case "note":
      return svg.children(
        h.rect.attrs({
          x: "2.5",
          y: "2.5",
          width: String(s - 5),
          height: String(s - 5),
          rx: "2",
          fill: "none",
          stroke: color,
          "stroke-width": "1.4",
        }),
        h.path.attrs({
          d: `M5 ${c - 1}h${s - 10}M5 ${c + 1.5}h${s - 12}`,
          stroke: color,
          "stroke-width": "1.2",
        }),
      );
    case "done":
      return svg.children(
        circle(h, { cx: String(c), cy: String(c), r: String(c - 1), fill: color }),
        h.path.attrs({
          d: `M${c - 3} ${c}l2 2 3.4-3.6`,
          stroke: "var(--bg)",
          "stroke-width": "1.6",
          fill: "none",
          "stroke-linecap": "round",
        }),
      );
    case "canceled":
      return svg.children(
        ring({ "stroke-width": "1.4" }),
        h.path.attrs({
          d: `M${c - 2.4} ${c - 2.4}l4.8 4.8M${c + 2.4} ${c - 2.4}l-4.8 4.8`,
          stroke: color,
          "stroke-width": "1.4",
        }),
      );
  }
};

/** A 16-unit line icon from a path, as the sidebar's view icons are drawn. */
export const LineIcon = <M>(h: Html.H<M>, d: string, size = 16) =>
  h.svg
    .class("icon")
    .attrs({
      width: String(size),
      height: String(size),
      viewBox: "0 0 16 16",
      fill: "none",
      stroke: "currentColor",
      "stroke-width": "1.5",
      "stroke-linejoin": "round",
      "stroke-linecap": "round",
      "aria-hidden": "true",
    })
    .children(h.path.attr("d", d));

/** The up-and-down chevron of a switcher button. */
export const UpDownIcon = <M>(h: Html.H<M>) =>
  h.svg
    .class("updown")
    .attrs({ width: "12", height: "12", viewBox: "0 0 12 12", "aria-hidden": "true" })
    .children(
      h.path.attrs({
        d: "M3.5 4.5L6 2l2.5 2.5M3.5 7.5L6 10l2.5-2.5",
        fill: "none",
        stroke: "currentColor",
        "stroke-width": "1.4",
        "stroke-linecap": "round",
        "stroke-linejoin": "round",
      }),
    );

/** A right-pointing chevron, turned down when `open`: the caret of something that expands in place. */
export const Chevron = <M>(h: Html.H<M>, open: boolean) =>
  h.svg
    .class("chevron", open && "open")
    .attrs({ width: "10", height: "10", viewBox: "0 0 10 10", "aria-hidden": "true" })
    .children(
      h.path.attrs({
        d: "M3.5 2l3 3-3 3",
        fill: "none",
        stroke: "currentColor",
        "stroke-width": "1.5",
        "stroke-linecap": "round",
        "stroke-linejoin": "round",
      }),
    );

/** Shared icon paths, in the sidebar's 16-unit box. */
export const icons = {
  search: "M7 2.5a4.5 4.5 0 1 1 0 9a4.5 4.5 0 0 1 0-9zM10.5 10.5l3 3",
  capture: "M8 3v10M3 8h10",
} as const;
