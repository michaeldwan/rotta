import { HtmlSubscription } from "@effect/ui/html";
import type { Overlay } from "./Shell.ts";

// The one place keys are handled. Each area declares its keys in its own
// directory (list/keys.ts, page/keys.ts, overlays/keys.ts, graph/keys.ts)
// with `declareKeys`, and listens for them in its component with
// `keySubscription`. The help overlay lists every declared key
// (shell/keymap.ts).
//
// A key is ignored:
//
// - while a field has focus (an input, a textarea, a select or anything
//   editable), unless the press says `whileTyping`;
// - while an overlay is open, unless its binding's scope is `graph` (the
//   graph is open) or `anywhere`;
// - with Ctrl, Alt or Meta held, unless the press asks for that modifier
//   (`mod` is Meta on a Mac and Ctrl elsewhere);
// - when a handler already took it, while an input method composes, and on
//   a held key's repeats, unless the press says `repeat`.
//
// A matched key's browser default is cancelled; every other key keeps it.
//
// In an area's component:
//
//   import { ListKeys } from "./keys.ts";
//   subscriptions: ({ props }) => [
//     keySubscription(ListKeys, props.overlay, (id) =>
//       id === "next" ? ListPaneMessage.PressedNext() : undefined),
//   ]
//
// A Subscription sees the Model and props but not `reads`, so the shell
// passes each area what is open over the page as its `overlay` prop.

/** The groups the help overlay lists keys under, in its order. */
export const keyGroups = ["Move", "Act", "Triage notes", "Graph", "Anywhere"] as const;
export type KeyGroup = (typeof keyGroups)[number];

/**
 * When a binding listens: `page`, with nothing open over the page (the
 * default); `graph`, while the graph is open; `anywhere`, with or without an
 * overlay.
 */
export type KeyScope = "page" | "graph" | "anywhere";

/** One press that triggers a binding: `HtmlKeyboard`'s matching rules, by `KeyboardEvent.key`. */
export interface KeyPress {
  readonly key: string;
  /** Meta on a Mac, Ctrl elsewhere. */
  readonly mod?: boolean | undefined;
  readonly shift?: boolean | undefined;
  readonly alt?: boolean | undefined;
  /** Also while a field has focus. */
  readonly whileTyping?: boolean | undefined;
  /** Also on a held key's repeats. */
  readonly repeat?: boolean | undefined;
}

export interface KeyBinding<Id extends string = string> {
  /** The binding's name within its area, which `keySubscription`'s handler gets. */
  readonly id: Id;
  readonly presses: ReadonlyArray<KeyPress>;
  /** The keys as help shows them: "↑ ↓", "⌘K or /". */
  readonly label: string;
  /** What it does, as help says it: "open the graph around the selected thing". */
  readonly description: string;
  readonly group: KeyGroup;
  readonly scope?: KeyScope | undefined;
}

/** An area's declared keys. */
export interface AreaKeys<Id extends string = string> {
  /** The area's name, for help's grouping and the uniqueness check. */
  readonly area: string;
  readonly bindings: ReadonlyArray<KeyBinding<Id>>;
}

/** Declares an area's keys: the list `keySubscription` listens for, and help lists. */
export const declareKeys = <const Id extends string>(
  area: string,
  bindings: ReadonlyArray<KeyBinding<Id>>,
): AreaKeys<Id> => ({ area, bindings });

/** Whether a binding listens while `overlay` is open: its scope against what is open over the page. */
export const listening = (binding: KeyBinding, overlay: Overlay): boolean => {
  const scope = binding.scope ?? "page";
  if (scope === "anywhere") return true;
  if (scope === "graph") return overlay._tag === "Graph";
  return overlay._tag === "None";
};

/**
 * Listens for an area's keys on the document, with the rules above, and
 * turns each matched binding's id into the area's message. A handler that
 * returns `undefined` for an id leaves that key alone, browser default
 * included, so an area can bind a key only while it applies (M on a
 * selected note).
 */
export const keySubscription = <Id extends string, Msg>(
  keys: AreaKeys<Id>,
  overlay: Overlay,
  handler: (id: Id) => Msg | undefined,
) =>
  HtmlSubscription.shortcuts(
    keys.bindings.flatMap((binding) => {
      if (!listening(binding, overlay)) return [];
      const message = handler(binding.id);
      if (message === undefined) return [];
      return binding.presses.map((press) => ({
        key: press.key,
        message,
        ...(press.mod === undefined ? {} : { mod: press.mod }),
        ...(press.shift === undefined ? {} : { shift: press.shift }),
        ...(press.alt === undefined ? {} : { alt: press.alt }),
        ...(press.whileTyping === undefined ? {} : { whileTyping: press.whileTyping }),
        ...(press.repeat === undefined ? {} : { repeat: press.repeat }),
        // The scope already says whether the binding listens over an overlay;
        // a modal dialog (the kit's Dialog) would otherwise silence it.
        ...((binding.scope ?? "page") === "page" ? {} : { whileModal: true }),
      }));
    }),
  );

/** A press as one string, for comparing two bindings: `mod+shift+k`. */
export const pressKey = (press: KeyPress): string =>
  [
    press.mod ? "mod" : "",
    press.alt ? "alt" : "",
    press.shift ? "shift" : "",
    press.key.toLowerCase(),
  ]
    .filter((part) => part !== "")
    .join("+");

/**
 * Presses two bindings both declare where both can listen: the same press in
 * scopes that overlap. An empty list means every key has one meaning.
 */
export const keyConflicts = (areas: ReadonlyArray<AreaKeys>): ReadonlyArray<string> => {
  const overlaps = (a: KeyScope, b: KeyScope) => a === b || a === "anywhere" || b === "anywhere";
  const seen: Array<{ readonly press: string; readonly scope: KeyScope; readonly name: string }> =
    [];
  const conflicts: Array<string> = [];
  for (const { area, bindings } of areas) {
    for (const binding of bindings) {
      const scope = binding.scope ?? "page";
      for (const press of binding.presses) {
        const key = pressKey(press);
        const name = `${area}.${binding.id}`;
        const other = seen.find((entry) => entry.press === key && overlaps(entry.scope, scope));
        if (other !== undefined) conflicts.push(`${key}: ${other.name} and ${name}`);
        seen.push({ press: key, scope, name });
      }
    }
  }
  return conflicts;
};
