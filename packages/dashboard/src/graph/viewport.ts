import { Mount } from "@effect/ui";
import { Effect, Queue, Stream } from "effect";

// The graph viewport's gestures, through a mount, since a view's handlers
// have no wheel event and can't cancel one: drag or scroll to pan, pinch or
// Cmd/Ctrl-scroll to zoom, the viewport's size, and which node the pointer
// or keyboard focus is on.
//
// Hover leaves a node only after a short grace, and entering another node
// replaces it at once, so the trace doesn't flash off and on while the
// pointer crosses the gap between two nodes.

export type ViewportEvent =
  | { readonly _tag: "Resized"; readonly width: number; readonly height: number }
  | { readonly _tag: "Panned"; readonly dx: number; readonly dy: number }
  | { readonly _tag: "Zoomed"; readonly cx: number; readonly cy: number; readonly factor: number }
  | { readonly _tag: "Hovered"; readonly id: number | null }
  | { readonly _tag: "Dragged"; readonly dragging: boolean };

/** How long the trace stays after the pointer leaves a node, in ms. */
export const hoverGrace = 160;

/** A node's thing id, from the nearest element with `data-mn`. */
const nodeId = (target: EventTarget | null): number | null => {
  const element = target instanceof Element ? target.closest("[data-mn]") : null;
  const id = element === null ? Number.NaN : Number(element.getAttribute("data-mn"));
  return Number.isNaN(id) ? null : id;
};

export const TrackViewport = Mount.makeStream("TrackViewport", {}, (viewport: HTMLElement) =>
  Stream.callback<ViewportEvent>((queue) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const send = (event: ViewportEvent) => Queue.offerUnsafe(queue, event);
        const pointers = new Map<number, { x: number; y: number }>();
        let hovered: number | null = null;
        let leave: ReturnType<typeof setTimeout> | undefined;
        const hover = (id: number | null) => {
          clearTimeout(leave);
          if (id === hovered) return;
          hovered = id;
          send({ _tag: "Hovered", id });
        };
        const local = (x: number, y: number) => {
          const box = viewport.getBoundingClientRect();
          return { x: x - box.left, y: y - box.top };
        };

        const down = (event: PointerEvent) => {
          if (event.target instanceof Element && event.target.closest("[data-mn], button")) return;
          pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
          viewport.setPointerCapture(event.pointerId);
          if (pointers.size === 1) send({ _tag: "Dragged", dragging: true });
        };
        const move = (event: PointerEvent) => {
          const previous = pointers.get(event.pointerId);
          if (previous === undefined) return;
          if (pointers.size === 1) {
            send({
              _tag: "Panned",
              dx: event.clientX - previous.x,
              dy: event.clientY - previous.y,
            });
          } else {
            const other = [...pointers].find(([id]) => id !== event.pointerId)?.[1];
            if (other !== undefined) {
              const before = Math.max(1, Math.hypot(previous.x - other.x, previous.y - other.y));
              const after = Math.hypot(event.clientX - other.x, event.clientY - other.y);
              const at = local((event.clientX + other.x) / 2, (event.clientY + other.y) / 2);
              send({ _tag: "Zoomed", cx: at.x, cy: at.y, factor: after / before });
            }
          }
          pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
        };
        const up = (event: PointerEvent) => {
          if (!pointers.delete(event.pointerId)) return;
          if (pointers.size === 0) send({ _tag: "Dragged", dragging: false });
        };
        const wheel = (event: WheelEvent) => {
          event.preventDefault();
          const scale =
            event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? viewport.clientHeight : 1;
          if (event.ctrlKey || event.metaKey) {
            const at = local(event.clientX, event.clientY);
            send({
              _tag: "Zoomed",
              cx: at.x,
              cy: at.y,
              factor: Math.exp(-event.deltaY * scale * 0.01),
            });
          } else send({ _tag: "Panned", dx: -event.deltaX * scale, dy: -event.deltaY * scale });
        };
        const over = (event: PointerEvent) => {
          if (pointers.size > 0) return;
          const id = nodeId(event.target);
          if (id !== null) hover(id);
        };
        const out = (event: PointerEvent) => {
          if (nodeId(event.target) === null || nodeId(event.relatedTarget) !== null) return;
          clearTimeout(leave);
          leave = setTimeout(() => hover(null), hoverGrace);
        };
        const focusIn = (event: FocusEvent) => {
          const id = nodeId(event.target);
          if (id !== null) hover(id);
        };
        const focusOut = (event: FocusEvent) => {
          if (nodeId(event.relatedTarget) === null) hover(null);
        };
        // The browser scrolls the viewport to bring a focused node into
        // view; that scroll becomes a pan, so the view stays the Model's.
        const scrolled = () => {
          const { scrollLeft, scrollTop } = viewport;
          if (scrollLeft === 0 && scrollTop === 0) return;
          viewport.scrollLeft = 0;
          viewport.scrollTop = 0;
          send({ _tag: "Panned", dx: -scrollLeft, dy: -scrollTop });
        };
        const resized = new ResizeObserver(() =>
          send({ _tag: "Resized", width: viewport.clientWidth, height: viewport.clientHeight }),
        );
        resized.observe(viewport);

        viewport.addEventListener("pointerdown", down);
        viewport.addEventListener("pointermove", move);
        viewport.addEventListener("pointerup", up);
        viewport.addEventListener("pointercancel", up);
        viewport.addEventListener("wheel", wheel, { passive: false });
        viewport.addEventListener("pointerover", over);
        viewport.addEventListener("pointerout", out);
        viewport.addEventListener("focusin", focusIn);
        viewport.addEventListener("focusout", focusOut);
        viewport.addEventListener("scroll", scrolled);
        return () => {
          clearTimeout(leave);
          resized.disconnect();
          viewport.removeEventListener("pointerdown", down);
          viewport.removeEventListener("pointermove", move);
          viewport.removeEventListener("pointerup", up);
          viewport.removeEventListener("pointercancel", up);
          viewport.removeEventListener("wheel", wheel);
          viewport.removeEventListener("pointerover", over);
          viewport.removeEventListener("pointerout", out);
          viewport.removeEventListener("focusin", focusIn);
          viewport.removeEventListener("focusout", focusOut);
          viewport.removeEventListener("scroll", scrolled);
        };
      }),
      (stop) => Effect.sync(stop),
    ),
  ),
);
