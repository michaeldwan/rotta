import { createSignal, createMemo, createResource, createEffect, onMount, For, Show } from "solid-js";
import { fetchSearch } from "../api";
import type { Thing } from "../types.gen";
import { effective } from "../forest";
import { Overlay } from "./Overlay";
import styles from "./CommandPalette.module.css";

// ID_RE is the canonical id shape: 16 lowercase Crockford base32 chars (the
// alphabet is 0-9 plus a-z minus i/l/o/u — internal/id/id.go). A pasted id
// matches; a plain search word does not, so the palette can offer a jump-by-id
// action without false-firing on ordinary text. Exported for the unit test that
// pins this gate (it forks the palette's jump-vs-search behavior).
export const ID_RE = /^[0-9a-hjkmnp-tv-z]{16}$/;

// PaletteItem is one selectable row: either the jump-by-id action or a search
// result. Both resolve to a thing id the palette navigates to.
type PaletteItem = { kind: "id"; id: string } | { kind: "thing"; thing: Thing };

function itemId(item: PaletteItem): string {
  return item.kind === "id" ? item.id : item.thing.id;
}

// CommandPalette is the Cmd-K overlay: type an id to jump straight to a thing, or
// type text to run a full-text search (the same /api/search the box uses) and
// jump to a hit. It searches across all scopes — it's a global finder — and
// hands the chosen id back to App, which routes through the canonical
// /thing/<id> entry so the scope resolves wherever the thing lives.
// LISTBOX_ID / optionId tie the combobox input to its listbox and active option
// for assistive tech (aria-controls / aria-activedescendant). The option ids must
// match the per-<li> ids rendered below.
const LISTBOX_ID = "cmdk-results";
const optionId = (i: number) => `cmdk-opt-${i}`;

export function CommandPalette(props: { onClose: () => void; onJump: (id: string) => void }) {
  const [query, setQuery] = createSignal("");
  const [selected, setSelected] = createSignal(0);
  let inputEl: HTMLInputElement | undefined;
  let listEl: HTMLUListElement | undefined;

  onMount(() => inputEl?.focus());

  // Search across all scopes (scope ""): the palette is a global jump, not bound
  // to the current list's scope. Gated on a non-empty query so a blank palette
  // doesn't fetch.
  const [hits] = createResource(
    () => query().trim() || null,
    (q) => fetchSearch(q, ""),
  );

  // idCandidate is the trimmed input when it's a full id, else null — drives the
  // top jump-by-id row.
  const idCandidate = createMemo<string | null>(() => {
    const t = query().trim().toLowerCase();
    return ID_RE.test(t) ? t : null;
  });

  const items = createMemo<PaletteItem[]>(() => {
    const out: PaletteItem[] = [];
    const id = idCandidate();
    if (id) out.push({ kind: "id", id });
    // A rejected search re-throws when read; fall back to no results rather than
    // crashing the overlay (there's no ErrorBoundary above it).
    for (const thing of (hits.error ? [] : hits()) ?? []) out.push({ kind: "thing", thing });
    return out;
  });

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

  function activate(item: PaletteItem) {
    props.onJump(itemId(item));
    props.onClose();
  }

  function onKeyDown(e: KeyboardEvent) {
    // The palette owns its keys while open — stop them reaching App's window
    // handler (which would clear the find box on Escape or move the tree).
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
                {item.kind === "thing" ? (
                  <>
                    <span class={styles.title}>{item.thing.title}</span>
                    <span class={styles.meta}>{effective(item.thing)}</span>
                    <span class={styles.rowId}>{item.thing.id}</span>
                  </>
                ) : (
                  <>
                    <span class={styles.jump}>→ open</span>
                    <span class={styles.rowId}>{item.id}</span>
                  </>
                )}
              </li>
            )}
          </For>
          <Show when={query().trim() && items().length === 0 && !hits.loading}>
            {/* role=presentation: this is a status line, not a selectable option,
                so it must not count as a listbox child for assistive tech. */}
            <li role="presentation" class={styles.empty}>no matches</li>
          </Show>
        </ul>
      </div>
    </Overlay>
  );
}
