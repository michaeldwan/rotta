import { createSignal, createMemo, createResource, createEffect, onMount, For, Show } from "solid-js";
import { fetchSearch } from "../api";
import type { Thing } from "../types.gen";
import { effective } from "../forest";
import { Overlay } from "./Overlay";
import styles from "./CommandPalette.module.css";

// CommandPalette is the Cmd-K overlay: type text, an id, or an id prefix to run
// /api/search in the current scope, then jump to a hit. /api/search does
// substring text matching over prose/comments and prefix-only matching over ids.
// It hands the chosen id back to App, which routes through the canonical
// /thing/<id> entry so the scope resolves wherever the thing lives.
// LISTBOX_ID / optionId tie the combobox input to its listbox and active option
// for assistive tech (aria-controls / aria-activedescendant). The option ids must
// match the per-<li> ids rendered below.
const LISTBOX_ID = "cmdk-results";
const optionId = (i: number) => `cmdk-opt-${i}`;

interface SearchKey {
  q: string;
  scope: string;
}

interface SearchResult {
  key: SearchKey;
  things: Thing[];
}

function sameSearchKey(a: SearchKey | null, b: SearchKey | undefined): boolean {
  return a != null && b != null && a.q === b.q && a.scope === b.scope;
}

export function commandPaletteItems(key: SearchKey | null, result: SearchResult | undefined, errored: boolean): Thing[] {
  if (errored || !sameSearchKey(key, result?.key)) return [];
  return result?.things ?? [];
}

export function CommandPalette(props: { scope: string; onClose: () => void; onJump: (id: string) => void }) {
  const [query, setQuery] = createSignal("");
  const [selected, setSelected] = createSignal(0);
  let inputEl: HTMLInputElement | undefined;
  let listEl: HTMLUListElement | undefined;

  onMount(() => inputEl?.focus());
  const trimmedQuery = createMemo(() => query().trim());

  // Search the current list scope. Gated on a non-empty query so a blank palette
  // doesn't fetch.
  const searchKey = createMemo<SearchKey | null>(() => (trimmedQuery() ? { q: trimmedQuery(), scope: props.scope } : null));
  const [hits] = createResource(
    searchKey,
    async (key): Promise<SearchResult> => ({ key, things: await fetchSearch(key.q, key.scope) }),
  );

  // A rejected search re-throws when read; fall back to no results rather than
  // crashing the overlay (there's no ErrorBoundary above it).
  const items = createMemo<Thing[]>(() => commandPaletteItems(searchKey(), hits.error ? undefined : hits(), Boolean(hits.error)));

  // Keep the highlight in range as the result set changes (a new query usually
  // shrinks or grows the list); snap back to the top.
  createEffect(() => {
    items();
    setSelected(0);
  });

  // activeId is the active option's element id for aria-activedescendant — the
  // combobox pattern's pointer from the focused input to the highlighted option.
  // undefined when there are no results, so the attribute clears (nothing to point at).
  const activeId = createMemo(() => (items().length > 0 ? optionId(selected()) : undefined));

  // Scroll the active option into view as the highlight moves under arrow-nav, so
  // a selection past the visible window stays on screen.
  createEffect(() => {
    const i = selected();
    if (!listEl || items().length === 0) return;
    listEl.querySelector<HTMLElement>(`#${optionId(i)}`)?.scrollIntoView({ block: "nearest" });
  });

  function activate(item: Thing) {
    props.onJump(item.id);
    props.onClose();
  }

  function onKeyDown(e: KeyboardEvent) {
    // The palette owns its keys while open. App's window handler already ignores
    // keystrokes aimed at a text field, and stopping propagation keeps that true
    // even if that guard changes.
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      props.onClose();
      return;
    }
    const list = items();
    if (e.key === "ArrowDown") {
      e.preventDefault();
      e.stopPropagation();
      if (list.length > 0) setSelected((i) => Math.min(i + 1, list.length - 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      e.stopPropagation();
      if (list.length > 0) setSelected((i) => Math.max(i - 1, 0));
    } else if (e.key === "Enter") {
      e.preventDefault();
      e.stopPropagation();
      const item = list[selected()];
      if (item) activate(item);
    }
  }

  return (
    <Overlay onClose={props.onClose} align="top">
      <div class={styles.palette} role="dialog" aria-modal="true" aria-label="command palette">
        <input
          ref={inputEl}
          class={styles.input}
          placeholder="Jump to id or search title + body…"
          aria-label="Jump to a thing by id or search"
          role="combobox"
          aria-expanded={items().length > 0}
          aria-controls={LISTBOX_ID}
          aria-activedescendant={activeId()}
          aria-autocomplete="list"
          value={query()}
          onInput={(e) => setQuery(e.currentTarget.value)}
          onKeyDown={onKeyDown}
        />
        <ul ref={listEl} id={LISTBOX_ID} class={styles.results} role="listbox" aria-label="results">
          <For each={items()}>
            {(item, i) => (
              <li
                id={optionId(i())}
                role="option"
                aria-selected={i() === selected()}
                classList={{ [styles.row]: true, [styles.active]: i() === selected() }}
                onMouseEnter={() => setSelected(i())}
                onClick={() => activate(item)}
              >
                <span class={styles.title}>{item.title}</span>
                <span class={styles.meta}>{effective(item)}</span>
                <span class={styles.rowId}>{item.id}</span>
              </li>
            )}
          </For>
          <Show when={trimmedQuery() && items().length === 0 && !hits.loading}>
            {/* role=presentation: this is a status line, not a selectable option,
                so it must not count as a listbox child for assistive tech. */}
            <li role="presentation" class={styles.empty}>no matches</li>
          </Show>
        </ul>
      </div>
    </Overlay>
  );
}
