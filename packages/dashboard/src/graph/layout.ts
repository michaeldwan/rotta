import { Mount } from "@effect/ui";
import { Effect, Schema, Stream } from "effect";
import type { ELK, ELKConstructorArguments, ElkExtendedEdge, ElkNode } from "elkjs/lib/elk-api.js";
import { hashText } from "./model.ts";
import type { Layout, Point, Rect } from "./geometry.ts";

// Lays the graph out with elkjs, through a mount, off the main thread. elkjs's
// API module and its worker script load the first time a graph is laid out,
// so neither is in the app's entry chunk or the graph's. The worker, the
// browser's own thread, runs every layout, so the page stays responsive while
// a large plan lays out; the worker ends when the graph closes.

/** What a layout run reports: a layout, or why there is none. */
export type LayoutOutcome =
  | { readonly _tag: "Laid"; readonly layout: Layout }
  | { readonly _tag: "Failed"; readonly message: string };

/** The layouts made in this document, by signature, so going back to a graph shown before is instant. */
const made = new Map<string, Layout>();
const keep = 24;

const remember = (layout: Layout) => {
  made.delete(layout.sig);
  made.set(layout.sig, layout);
  while (made.size > keep) {
    const oldest = made.keys().next().value;
    if (oldest === undefined) break;
    made.delete(oldest);
  }
};

const startElk = async (): Promise<ELK> => {
  const [api, { default: workerUrl }] = await Promise.all([
    import("elkjs/lib/elk-api.js"),
    import("elkjs/lib/elk-worker.min.js?url"),
  ]);
  // elk-api is CommonJS with an `exports.default`: a bundler's interop gives
  // the class as `default` or as `default.default`.
  type Constructor = new (args?: ELKConstructorArguments) => ELK;
  const module = api as unknown as { default: Constructor | { default: Constructor } };
  const Elk = "default" in module.default ? module.default.default : module.default;
  return new Elk({ workerUrl });
};

/** The layout ELK returned, as rectangles by drawn id and routes by edge id, every coordinate in the root's frame. */
export const layoutFrom = (sig: string, root: ElkNode): Layout => {
  const rects: Record<string, Rect> = {};
  const routes: Record<string, ReadonlyArray<Point>> = {};
  const walk = (node: ElkNode) => {
    for (const child of node.children ?? []) {
      rects[child.id.slice(1)] = {
        x: child.x ?? 0,
        y: child.y ?? 0,
        width: child.width ?? 0,
        height: child.height ?? 0,
      };
      walk(child);
    }
    for (const edge of (node.edges ?? []) as ReadonlyArray<ElkExtendedEdge>) {
      const section = edge.sections?.[0];
      if (section !== undefined)
        routes[edge.id] = [section.startPoint, ...(section.bendPoints ?? []), section.endPoint].map(
          ({ x, y }) => ({ x, y }),
        );
    }
  };
  walk(root);
  return { sig, width: root.width ?? 0, height: root.height ?? 0, rects, routes };
};

const message = (cause: unknown) =>
  cause instanceof Error ? cause.message : typeof cause === "string" ? cause : "Layout failed.";

/**
 * Lays out the graph in `graph`, the ELK input as JSON, and again whenever it
 * changes, reporting each outcome. One worker serves the element's life.
 */
export const LayOutGraph = Mount.makeStream(
  "LayOutGraph",
  { args: { graph: Schema.String } },
  (_node: HTMLElement, _args, changes) =>
    Stream.unwrap(
      Effect.gen(function* () {
        let elk: ELK | undefined;
        yield* Effect.addFinalizer(() => Effect.sync(() => elk?.terminateWorker()));
        const layOut = ({ graph }: { readonly graph: string }) => {
          const sig = hashText(graph);
          const known = made.get(sig);
          if (known !== undefined)
            return Effect.succeed<LayoutOutcome>({ _tag: "Laid", layout: known });
          return Effect.tryPromise({
            try: async () => {
              elk ??= await startElk();
              const root = await elk.layout(JSON.parse(graph) as ElkNode);
              return layoutFrom(sig, root);
            },
            catch: message,
          }).pipe(
            Effect.map((layout): LayoutOutcome => {
              remember(layout);
              return { _tag: "Laid", layout };
            }),
            Effect.catch((reason) => {
              elk?.terminateWorker();
              elk = undefined;
              return Effect.succeed<LayoutOutcome>({ _tag: "Failed", message: reason });
            }),
          );
        };
        return changes.pipe(Stream.mapEffect(layOut));
      }),
    ),
);
