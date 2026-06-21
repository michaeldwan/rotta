import { createSignal, createMemo, createEffect, createResource, onMount, onCleanup, Show, For, batch } from "solid-js";
import type { Forest } from "./types.gen";
import { fetchForest, fetchVersion, fetchMeta } from "./api";
import { flattenForest, ancestorIds, chooseRevealCandidate, revealNotice, type TreeRow } from "./forest";
import type { FlattenResult } from "./forest";
import { Tree } from "./components/Tree";
import { Detail } from "./components/Detail";
import { HelpOverlay } from "./components/HelpOverlay";
import styles from "./App.module.css";

// Poll cadence — internal/tui/app.go's pollInterval. A committed change (local or
// synced) reaches the view within ~500ms.
const POLL_MS = 500;
// Redraw cadence so relative timestamps ("2m ago") advance while data is
// unchanged — internal/tui/app.go's redrawInterval (30s).
const REDRAW_MS = 30_000;

export function App() {
  const [forest, setForest] = createSignal<Forest>([]);
  const [error, setError] = createSignal<string | null>(null);
  const [loaded, setLoaded] = createSignal(false);
  // -1 can't equal any real data_version, so the first poll always loads
  // (app.go's watermark: -1 sentinel).
  let watermark = -1;

  const [selID, setSelID] = createSignal<string>("");
  const [collapsed, setCollapsed] = createSignal<Set<string>>(new Set());
  const [showAll, setShowAll] = createSignal(false);
  const [query, setQuery] = createSignal("");
  // scope is the project filter applied server-side on the forest load. ""
  // means all projects. The options come from /api/meta (db.DistinctScopes).
  const [scope, setScope] = createSignal("");
  const [meta] = createResource(fetchMeta);
  const [showHelp, setShowHelp] = createSignal(false);
  // Bumped on the redraw tick to re-evaluate relative-time memos without a reload.
  const [clock, setClock] = createSignal(0);
  // outOfScope is the notice naming which filter an edge click had to relax to
  // reveal its target; null when navigation stayed within the active filters.
  const [outOfScope, setOutOfScope] = createSignal<string | null>(null);
  // The last applied watermark, exposed reactively so the detail pane refetches
  // the selected thing when the data changes (not only when the selection moves).
  const [dataVersion, setDataVersion] = createSignal(0);

  const flat = createMemo<FlattenResult>(() =>
    flattenForest(forest(), { collapsed: collapsed(), showAll: showAll(), query: query() }),
  );
  const rows = createMemo<TreeRow[]>(() => flat().rows);

  // selectedRow tracks the selection by ID across reloads; when the selection
  // falls out of the visible set (filtered out, deleted), it snaps to the first
  // visible row — TreePanel.snapCursorToVisible.
  const selectedRow = createMemo<TreeRow | undefined>(() => {
    const list = rows();
    const found = list.find((r) => r.thing.id === selID());
    if (found) return found;
    return list[0];
  });

  // Keep selID pinned to a real visible row after every rebuild, so the cursor
  // never points at a hidden/gone thing (TreePanel.snapCursorToVisible). This is
  // a side effect — write selID to follow the resolved row — so it's a
  // createEffect, not a memo.
  createEffect(() => {
    const id = selectedRow()?.thing.id ?? "";
    if (id !== selID()) setSelID(id);
  });

  function reportError(e: unknown) {
    setError(e instanceof Error ? e.message : String(e));
  }

  // load fetches the (scoped) forest and applies it, returning the loaded forest
  // so callers that need to act on the fresh data in the same flow (navigateTo's
  // cross-scope reveal) can chain on it. Resolves to undefined on error (already
  // reported).
  function load(version: number): Promise<Forest | undefined> {
    return fetchForest(scope())
      .then((f) => {
        batch(() => {
          setForest(f);
          setLoaded(true);
          setError(null);
          // Publish the applied version so the detail pane refetches the selected
          // thing when its underlying data changed (not only on selection move).
          setDataVersion(version);
        });
        return f;
      })
      .catch((e) => {
        reportError(e);
        return undefined;
      });
  }

  // poll mirrors app.go's refresh: read the watermark, reload the forest only
  // when it advanced. Selection and scroll survive because the load only swaps
  // the data — selID and collapsed are independent signals.
  function poll() {
    fetchVersion()
      .then((v) => {
        if (v === watermark) return;
        watermark = v;
        load(v);
      })
      .catch(reportError);
  }

  // toggleCollapsed flips a node's expand state by id — the tree twisty, the `l`
  // key, and collapseOrAscend route through it.
  function toggleCollapsed(id: string) {
    const next = new Set(collapsed());
    if (next.has(id)) next.delete(id);
    else next.add(id);
    setCollapsed(next);
  }

  // selectRow is plain selection (tree click or keyboard move): it clears any
  // out-of-scope notice a prior edge-click navigation left behind.
  function selectRow(id: string) {
    setOutOfScope(null);
    setSelID(id);
  }

  // selectScope changes the project filter and reloads immediately. The scope is
  // a client-side request param, not part of the data_version watermark, so the
  // poll won't pick it up on its own — reload here. The version is unchanged
  // (scope alters which roots are visible, not any one thing's data), so we pass
  // the current dataVersion() rather than bumping it.
  function selectScope(value: string) {
    if (value === scope()) return;
    // Clear any out-of-scope notice a prior edge-click navigation left behind, the
    // same way selectRow does — a manual scope change isn't that revealed target.
    setOutOfScope(null);
    setScope(value);
    void load(dataVersion());
  }

  // navigateInForest reveals a target in the given forest: expand its ancestors,
  // then relax the client-side filters (title query, done/canceled) only as far as
  // needed. The relaxation decision is the pure chooseRevealCandidate (no signal
  // churn) so it honors flattenForest's real semantics — notably that an active
  // query suppresses the done/canceled gate, so dropping the query alone can
  // re-hide a terminal target. extraRelaxed names a filter already dropped upstream
  // (the project scope) so the notice credits every relaxation, not just the
  // client-side ones. If the target isn't in f at all (gone since the click), the
  // choice reports found:false — clear the notice and select anyway, and selectedRow
  // snaps back to a visible row.
  function navigateInForest(f: Forest, id: string, extraRelaxed: string[]) {
    const next = new Set(collapsed());
    for (const a of ancestorIds(f, id).ancestors) next.delete(a);

    const choice = chooseRevealCandidate(f, id, next, { showAll: showAll(), query: query() });

    batch(() => {
      setCollapsed(next);
      // Credit a relaxation only when it actually revealed the target. found means
      // it's now visible; not found means the target is gone, so naming "the project
      // scope" would mislead — clear the notice instead.
      const relaxed = choice.found ? [...extraRelaxed, ...choice.relaxed] : [];
      if (choice.found) {
        setQuery(choice.query);
        setShowAll(choice.showAll);
      }
      setOutOfScope(revealNotice(relaxed));
      setSelID(id);
    });
  }

  // navigateTo selects an edge neighbor and reveals it. A target absent from the
  // loaded forest is either out of the active project scope (the forest is loaded
  // scoped server-side) or gone (a deleted neighbor, or a load/click race). When a
  // scope is active, drop it and reload so a cross-scope neighbor becomes
  // reachable, crediting scope in the notice. With no scope active, an absent
  // target can't be revealed, so navigation falls through to plain selection,
  // which snaps back to a visible row.
  function navigateTo(id: string) {
    if (!id) return;
    // An edge click moves selection but the button that had focus unmounts when
    // the detail pane refetches, dropping focus to <body>. Land focus on the
    // (stable) detail pane so a keyboard user keeps their place and a screen
    // reader has an anchor next to the role=status reveal notice.
    focusDetail();
    if (!ancestorIds(forest(), id).found) {
      // Not in the current forest. With no scope active it's gone (deleted, or a
      // load/click race) — fall through to plain selection, which snaps back to a
      // visible row. With a scope active, drop it and reload via the shared loader
      // (so error/loaded/version bookkeeping runs), then reveal the now-present
      // target, crediting scope in the notice.
      if (scope() === "") {
        selectRow(id);
        return;
      }
      setScope("");
      void load(dataVersion()).then((f) => {
        if (f) navigateInForest(f, id, ["the project scope"]);
      });
      return;
    }
    navigateInForest(forest(), id, []);
  }

  onMount(() => {
    poll();
    const pollTimer = setInterval(poll, POLL_MS);
    const redrawTimer = setInterval(() => setClock((c) => c + 1), REDRAW_MS);
    window.addEventListener("keydown", onKeyDown);
    onCleanup(() => {
      clearInterval(pollTimer);
      clearInterval(redrawTimer);
      window.removeEventListener("keydown", onKeyDown);
    });
  });

  // --- selection movement (TreePanel cursor) ---
  function moveCursor(delta: number) {
    const list = rows();
    if (list.length === 0) return;
    const idx = Math.max(0, list.findIndex((r) => r.thing.id === selID()));
    const next = Math.min(Math.max(idx + delta, 0), list.length - 1);
    selectRow(list[next].thing.id);
  }

  function toggleExpand() {
    const row = selectedRow();
    if (!row?.hasChildren) return;
    toggleCollapsed(row.thing.id);
  }

  // collapseOrAscend: on an expanded node, collapse it; otherwise move to the
  // parent (the nearest shallower row above) — tree.go collapseOrAscend.
  function collapseOrAscend() {
    const list = rows();
    const idx = list.findIndex((r) => r.thing.id === selID());
    if (idx < 0) return;
    const row = list[idx];
    if (row.hasChildren && !collapsed().has(row.thing.id)) {
      toggleCollapsed(row.thing.id);
      return;
    }
    for (let i = idx - 1; i >= 0; i--) {
      if (list[i].depth < row.depth) {
        selectRow(list[i].thing.id);
        return;
      }
    }
  }

  // --- keyboard routing (app.go handleKey + tree.go Update) ---
  function onKeyDown(e: KeyboardEvent) {
    // While the help overlay is up, ? and Esc close it and everything else is
    // swallowed (app.go).
    if (showHelp()) {
      if (e.key === "?" || e.key === "Escape") {
        e.preventDefault();
        setShowHelp(false);
      }
      return;
    }
    // While a text input is focused, keystrokes belong to it: Enter commits the
    // find (blur, keep query), Esc clears, everything else edits the field
    // natively. Gating on the focused element (not a separate `finding` signal)
    // keeps the one source of truth the DOM already holds, so nav keys can't fire
    // against the tree while the user is typing.
    if (e.target instanceof HTMLInputElement) {
      if (e.key === "Enter") {
        e.preventDefault();
        blurFind();
      } else if (e.key === "Escape") {
        e.preventDefault();
        clearFind();
      }
      return;
    }
    // A focused <select> (the status control) owns its own arrow/typeahead keys;
    // don't let tree-nav hijack them.
    if (e.target instanceof HTMLSelectElement) return;
    switch (e.key) {
      case "j":
      case "ArrowDown":
        e.preventDefault();
        moveCursor(1);
        break;
      case "k":
      case "ArrowUp":
        e.preventDefault();
        moveCursor(-1);
        break;
      case "l":
      case "ArrowRight":
        e.preventDefault();
        toggleExpand();
        break;
      case "h":
      case "ArrowLeft":
        e.preventDefault();
        collapseOrAscend();
        break;
      case "a":
        e.preventDefault();
        setShowAll((s) => !s);
        break;
      case "/":
        e.preventDefault();
        focusFind();
        break;
      case "?":
        e.preventDefault();
        setShowHelp(true);
        break;
    }
  }

  let findInput: HTMLInputElement | undefined;
  function focusFind() {
    queueMicrotask(() => findInput?.focus());
  }
  // detailPaneEl is the focus anchor for edge-click navigation (navigateTo). It's
  // a stable tabindex=-1 container, so focusing it survives the detail refetch
  // that unmounts the clicked edge button.
  let detailPaneEl: HTMLElement | undefined;
  function focusDetail() {
    queueMicrotask(() => detailPaneEl?.focus());
  }
  function blurFind() {
    findInput?.blur();
  }
  function clearFind() {
    setQuery("");
    blurFind();
  }

  return (
    <div class={styles.app}>
      <header class={styles.header}>
        <span class={styles.brand}>things</span>
        <div class={styles.filters}>
          <input
            ref={findInput}
            class={styles.find}
            placeholder="/ fuzzy title…"
            aria-label="Fuzzy-filter the tree by title"
            value={query()}
            onInput={(e) => setQuery(e.currentTarget.value)}
          />
          <label class={styles.toggle}>
            <input type="checkbox" checked={showAll()} onChange={(e) => setShowAll(e.currentTarget.checked)} />
            done/canceled
          </label>
          <Show when={(meta()?.scopes?.length ?? 0) > 0}>
            <select
              class={styles.scope}
              value={scope()}
              onChange={(e) => selectScope(e.currentTarget.value)}
              aria-label="Filter the tree to a project"
              title="filter the tree to a project"
            >
              <option value="">all projects</option>
              <For each={meta()?.scopes}>{(s) => <option value={s}>{s}</option>}</For>
            </select>
          </Show>
          <button class={styles.helpBtn} onClick={() => setShowHelp(true)} title="show keys">
            ?
          </button>
        </div>
        <Show when={error()}>
          <span class={styles.error}>{error()}</span>
        </Show>
      </header>
      <div class={styles.body}>
        <section class={styles.treePane}>
          <div class={styles.paneTitle}>TREE</div>
          <Tree
            rows={rows()}
            selID={selectedRow()?.thing.id ?? ""}
            freshMin={flat().freshMin}
            freshMax={flat().freshMax}
            onSelect={selectRow}
            onToggle={toggleCollapsed}
          />
        </section>
        <section class={styles.detailPane} ref={detailPaneEl} tabindex={-1}>
          <div class={styles.paneTitle}>DETAIL</div>
          <Show when={loaded()} fallback={<div class={styles.empty}>loading…</div>}>
            <Detail
              id={selectedRow()?.thing.id ?? ""}
              row={selectedRow()}
              clock={clock()}
              version={dataVersion()}
              onChanged={poll}
              onNavigate={navigateTo}
              outOfScope={outOfScope()}
            />
          </Show>
        </section>
      </div>
      <Show when={showHelp()}>
        <HelpOverlay onClose={() => setShowHelp(false)} />
      </Show>
    </div>
  );
}
