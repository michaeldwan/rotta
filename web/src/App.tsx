import { createSignal, createMemo, createEffect, createResource, on, onMount, onCleanup, untrack, Show, For, batch, ErrorBoundary } from "solid-js";
import { Router, Route, Navigate, useParams, useSearchParams, useNavigate, type RouteSectionProps } from "@solidjs/router";
import type { Forest } from "./types.gen";
import { fetchForest, fetchVersion, fetchMeta, fetchThingScope, fetchSearch } from "./api";
import {
  flattenForest,
  ancestorIds,
  idPrefixMatches,
  deriveFacetVocab,
  deriveSubtypes,
  nextCursorIndex,
  pickDeclaredFacets,
  type TreeRow,
} from "./forest";
import type { FlattenResult } from "./forest";
import { scopePath, thingPath, canonicalThingPath, lensQuery, parseLenses, allParam, facetParam, Param, type Lenses } from "./route";
import { Tree } from "./components/Tree";
import { Detail } from "./components/Detail";
import { HelpOverlay } from "./components/HelpOverlay";
import { CommandPalette } from "./components/CommandPalette";
import { ChipGroup } from "./components/ChipGroup";
import styles from "./App.module.css";

// Poll cadence -- internal/tui/app.go's pollInterval. A committed change reaches
// the view within about 500ms.
const POLL_MS = 500;
// Redraw cadence so relative timestamps ("2m ago") advance while data is
// unchanged — internal/tui/app.go's redrawInterval (30s).
const REDRAW_MS = 30_000;

// EMPTY_SET is the search-result set while a query is in flight (or hit nothing):
// a non-null empty set matches no rows, so the tree clears until results land
// rather than flashing the whole forest.
const EMPTY_SET: ReadonlySet<string> = new Set<string>();

// App wires the URL grammar to the shell. State lives in the URL: the scope and
// the focused thing are the path; the lenses (search + facets) are query params
// (see route.ts). Shell is the Router root layout so it stays mounted across
// every route — selecting a thing or toggling a lens never tears down the poll
// loop or the loaded forest. /thing/<id> is the canonical entry: it resolves the
// thing's scope server-side and redirects into the two-pane URL.
export function App() {
  // A single root ErrorBoundary is the structural backstop: reading an errored
  // Solid resource re-throws, and without a boundary the whole shell tears down
  // to a blank page. The known error paths are guarded inline (Detail's thing,
  // the meta reads), so this fallback catches only the genuinely unexpected — it
  // offers a reload rather than a white screen.
  return (
    <ErrorBoundary fallback={(err, reset) => <AppError message={errorText(err)} reset={reset} />}>
      <Router root={Shell}>
        <Route path={["/", "/scope/:scope", "/scope/:scope/thing/:thingId"]} component={() => null} />
        <Route path="/thing/:id" component={ThingRedirect} />
      </Router>
    </ErrorBoundary>
  );
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// AppError is the ErrorBoundary fallback — the last-resort screen when something
// outside the inline guards throws. reset re-mounts the subtree so a transient
// failure can recover without a full page reload.
function AppError(props: { message: string; reset: () => void }) {
  return (
    <div class={styles.appError} role="alert">
      <strong>Something went wrong.</strong>
      <span>{props.message}</span>
      <button type="button" onClick={props.reset}>
        reload the view
      </button>
    </div>
  );
}

// ThingRedirect is the /thing/<id> canonical entry. It asks the server which
// scope to land in (a multi-scope thing is resolved server-side, preferring the
// launch cwd) and replaces the URL with the two-pane route — or the all-scopes
// root for a scopeless thing. replace, not push, so Back skips the bare entry.
function ThingRedirect() {
  const params = useParams();
  const [resolved] = createResource(() => params.id, fetchThingScope);
  return (
    // A failed resolve (a bad or deleted id in a pasted /thing/<id> link) sends
    // the user to the all-scopes view rather than white-screening on the thrown
    // resource error — reading resolved() would re-throw, so the error case is
    // checked first and never reaches that read.
    <Show when={!resolved.error} fallback={<Navigate href="/" />}>
      <Show when={resolved()} fallback={<div class={styles.empty}>resolving…</div>}>
        {(r) => <Navigate href={r().scope ? thingPath(r().scope, params.id!) : "/"} />}
      </Show>
    </Show>
  );
}

function Shell(props: RouteSectionProps) {
  const routeParams = useParams();
  const [search, setSearch] = useSearchParams();
  const navigate = useNavigate();

  // Route-derived state — the single source of truth. Scope and the focused
  // thing are the path; the lenses are query params. A scope id carries ':' and
  // '/', so it rides the path percent-encoded and decodes back out here.
  const scope = () => (routeParams.scope ? decodeURIComponent(routeParams.scope) : "");
  const selID = () => routeParams.thingId ?? "";
  // lenses decodes the query-param half of the URL (route.ts owns the grammar);
  // query/showAll read off it for the controlled find input and toggle.
  const lenses = createMemo<Lenses>(() => parseLenses(search));
  const query = () => lenses().query;
  const showAll = () => lenses().showAll;
  // findText is the find box's own value, decoupled from the URL's q to avoid the
  // router-transition keystroke revert (see onFindInput). It mirrors q on an
  // external change (Back/Forward, Esc-clear); defer skips the redundant initial
  // sync since the signal already starts at q.
  const [findText, setFindText] = createSignal(query());
  createEffect(on(query, (q) => setFindText(q), { defer: true }));

  const [forest, setForest] = createSignal<Forest>([]);
  // forestScope is the scope the loaded forest belongs to (null before the first
  // load). The forest signal still holds the previous scope's data during the
  // async window after a scope change, so the rendered tree gates on this matching
  // the current route scope — otherwise a set scope would briefly show the prior
  // scope's (or all) things (the cross-scope leak).
  const [forestScope, setForestScope] = createSignal<string | null>(null);
  const [error, setError] = createSignal<string | null>(null);
  const [loaded, setLoaded] = createSignal(false);
  // -1 can't equal any real data_version, so the first poll always loads
  // (app.go's watermark: -1 sentinel).
  let watermark = -1;

  const [collapsed, setCollapsed] = createSignal<Set<string>>(new Set());
  const [meta] = createResource(fetchMeta);
  // metaData reads the meta resource guarded: reading an errored resource
  // re-throws, so a transient /api/meta failure would otherwise crash through the
  // controls that read it. undefined while loading or after a failure — every
  // reader already tolerates an absent vocabulary.
  const metaData = () => (meta.error ? undefined : meta());
  // currentForest is the forest only when it belongs to the current route scope;
  // [] during the post-scope-change load window so no stale/other-scope rows
  // render. Everything downstream (flatten, search id-prefix, ancestor expand)
  // reads this, keeping the rendered tree consistent with the route scope.
  const currentForest = createMemo<Forest>(() => (forestScope() === scope() ? forest() : []));
  const [showHelp, setShowHelp] = createSignal(false);
  const [showPalette, setShowPalette] = createSignal(false);

  // searchHits runs the q lens against /api/search (substring over
  // title/body, goals' outcome/verification, and comments — more than the tree's title text),
  // scoped to the current list. searchKey is content-compared so the resource
  // refetches only when q or the scope actually changes — not on every lenses()
  // emit (a chip/toggle re-derives lenses() and would otherwise re-issue the
  // same search). null when q is empty, so a blank search never fetches.
  const searchKey = createMemo<{ q: string; scope: string } | null>(
    () => (lenses().query ? { q: lenses().query, scope: scope() } : null),
    null,
    { equals: (a, b) => a?.q === b?.q && a?.scope === b?.scope },
  );
  const [searchHits] = createResource(searchKey, ({ q, scope: s }) => fetchSearch(q, s));
  // searchIds is the flatten lens for q: null when q is empty (no constraint),
  // else the hit set. The set unions the server's text hits (/api/search over
  // title/body, goals' outcome/verification, and comments) with a client-side id-prefix match
  // against the loaded forest — so pasting an id or id-prefix surfaces that exact
  // thing even when no text matches. EMPTY_SET while the text fetch is in flight
  // (with no id hits) so the tree narrows immediately instead of flashing the
  // whole forest mid-search.
  const searchIds = createMemo<ReadonlySet<string> | null>(() => {
    if (!lenses().query) return null;
    const idHits = idPrefixMatches(currentForest(), lenses().query);
    // A rejected search drops the text constraint instead of re-throwing (reading
    // an errored resource re-throws); fall back to any id-prefix hits, or no
    // constraint when there are none.
    if (searchHits.error) return idHits.size > 0 ? idHits : null;
    const hits = searchHits();
    if (!hits) return idHits.size > 0 ? idHits : EMPTY_SET;
    const set = new Set(idHits);
    for (const t of hits) set.add(t.id);
    return set;
  });
  // Bumped on the redraw tick to re-evaluate relative-time memos without a reload.
  const [clock, setClock] = createSignal(0);
  // The last applied watermark, exposed reactively so the detail pane refetches
  // the selected thing when the data changes (not only when the selection moves).
  const [dataVersion, setDataVersion] = createSignal(0);
  const declaredFacetKeys = createMemo<string[]>(() => metaData()?.facets ?? []);
  const activeFacets = createMemo(() => pickDeclaredFacets(lenses().facets, declaredFacetKeys()));

  const flat = createMemo<FlattenResult>(() =>
    flattenForest(currentForest(), {
      collapsed: collapsed(),
      showAll: lenses().showAll,
      searchIds: searchIds(),
      status: lenses().status,
      subtype: lenses().subtype,
      facets: activeFacets(),
    }),
  );
  const rows = createMemo<TreeRow[]>(() => flat().rows);
  // firstMatchId is the first lens-matched row's id (search/facet hit), threaded
  // to the tree so it scrolls that hit into view when a new search resolves.
  const firstMatchId = createMemo<string | undefined>(() => rows().find((r) => r.isMatch)?.thing.id);
  // Client-derived chip vocabularies: declared facet keys come from /api/meta,
  // while distinct facet values and subtypes come from the loaded forest.
  const facetVocab = createMemo(() => deriveFacetVocab(currentForest(), declaredFacetKeys()));
  const subtypeVocab = createMemo(() => deriveSubtypes(currentForest()));

  // selectedRow is the focused thing's visible tree row, looked up by the URL's
  // thingId. It feeds the tree highlight and the detail pane's progress rollup;
  // it's undefined when the focus is filtered out of the visible set (the detail
  // pane still fetches it by id, so the thing renders regardless).
  const selectedRow = createMemo<TreeRow | undefined>(() => rows().find((r) => r.thing.id === selID()));

  // Expand the focused thing's ancestors so its row is reachable in the tree.
  // Tracks only the focus and the forest — the collapsed set is read untracked,
  // so collapsing one of the focused thing's own ancestors via the twisty isn't
  // immediately sprung back open by this effect. It only ever opens nodes (never
  // re-collapses), so other manual collapses survive too.
  createEffect(() => {
    const id = selID();
    const f = currentForest();
    if (!id) return;
    const { ancestors, found } = ancestorIds(f, id);
    if (!found || ancestors.length === 0) return;
    untrack(() => {
      const next = new Set(collapsed());
      let changed = false;
      for (const a of ancestors) {
        if (next.delete(a)) changed = true;
      }
      if (changed) setCollapsed(next);
    });
  });

  // Auto-expand the ancestors of every search hit so a matching child isn't hidden
  // under a collapsed/contextual parent. Tracks the hit set and the forest; the
  // collapsed set is read untracked (like the focus-ancestor effect) so a manual
  // re-collapse isn't immediately sprung open. Only ever opens nodes.
  createEffect(() => {
    const ids = searchIds();
    const f = currentForest();
    if (!ids || ids.size === 0) return;
    untrack(() => {
      const next = new Set(collapsed());
      let changed = false;
      for (const hit of ids) {
        const { ancestors } = ancestorIds(f, hit);
        for (const a of ancestors) {
          if (next.delete(a)) changed = true;
        }
      }
      if (changed) setCollapsed(next);
    });
  });

  function reportError(e: unknown) {
    setError(errorText(e));
  }

  // load fetches the (scoped) forest and applies it. version is the watermark to
  // publish so the detail pane refetches the selected thing when its data changed
  // (not only on a selection move).
  function load(version: number): Promise<void> {
    // Capture the scope this fetch is for. A rapid scope change can leave two
    // loads in flight; without this guard an earlier scope's fetch resolving last
    // would clobber the current scope's forest (the cross-scope leak). Drop any
    // resolve whose scope is no longer current — the newer load owns the signal.
    const reqScope = scope();
    return fetchForest(reqScope)
      .then((f) => {
        if (reqScope !== scope()) return;
        batch(() => {
          setForest(f);
          setForestScope(reqScope);
          setLoaded(true);
          setError(null);
          setDataVersion(version);
        });
      })
      .catch(reportError);
  }

  // poll mirrors app.go's refresh: read the watermark, reload the forest only
  // when it advanced. Selection and scroll survive because the load only swaps
  // the data — the focus (URL) and collapsed set are independent.
  function poll() {
    fetchVersion()
      .then((v) => {
        setError(null);
        if (v === watermark) return;
        watermark = v;
        void load(v);
      })
      .catch(reportError);
  }

  // The scope is a request param, not part of the data_version watermark, so the
  // poll won't reload on its own when the route's scope changes — reload here.
  // defer skips the initial run (onMount's poll does the first load); the version
  // is unchanged since scope alters which roots show, not any one thing's data.
  createEffect(on(scope, () => void load(dataVersion()), { defer: true }));

  // toggleCollapsed flips a node's expand state by id — the tree twisty, the `l`
  // key, and collapseOrAscend route through it.
  function toggleCollapsed(id: string) {
    const next = new Set(collapsed());
    if (next.has(id)) next.delete(id);
    else next.add(id);
    setCollapsed(next);
  }

  // openThing focuses a thing by routing to its two-pane URL. Within a scope the
  // path is built directly and the active lenses ride along. From the all-scopes
  // view the thing's scope is unknown client-side, so it routes through the
  // canonical resolver (jumpToThing). replace=true is for keyboard cursor moves —
  // they update the URL without stacking a history entry per keystroke; a click
  // pushes so Back returns to the prior thing.
  function openThing(id: string, replace: boolean) {
    if (!id) return;
    if (scope()) {
      navigate(thingPath(scope(), id) + lensQuery(lenses()), { replace });
      return;
    }
    jumpToThing(id, replace);
  }

  // jumpToThing resolves a thing's scope server-side (it may belong to several;
  // the server picks one, preferring the launch cwd) and routes into the two-pane
  // URL for that scope — or the all-scopes root for a scopeless thing. Used for
  // all-scopes selection and edge-neighbor jumps, where the target's scope may
  // differ from the current one; it lands a fresh view, so it carries no lenses.
  // The resolves are async, so a rapid second jump (e.g. holding j in the
  // all-scopes view) must win even if it resolves first: pendingJump records the
  // latest requested id, and a resolve that's no longer the latest is dropped so
  // navigation can't land out of order.
  let pendingJump = "";
  function jumpToThing(id: string, replace: boolean) {
    pendingJump = id;
    fetchThingScope(id)
      .then((r) => {
        if (pendingJump !== id) return;
        navigate(r.scope ? thingPath(r.scope, id) : "/", { replace });
      })
      // A failed resolve is a bad/deleted id, not a dead server — don't raise the
      // "server stopped" banner (reportError). A genuinely down server surfaces
      // through the poll instead. Log and leave the user where they are.
      .catch((e) => console.error("jump resolve failed", e));
  }

  // selectScope changes the project filter, keeping the active lenses and dropping
  // the focused thing (it may not exist in the new scope). A click on the selector
  // is a deliberate move, so it pushes history.
  function selectScope(value: string) {
    if (value === scope()) return;
    navigate(scopePath(value) + lensQuery(lenses()));
  }

  // navigateTo jumps to an edge neighbor. The neighbor may live in another scope,
  // so it always routes through the canonical resolver. Focus lands on the stable
  // detail pane first: the clicked edge button unmounts when the pane refetches,
  // dropping focus to <body>, so a keyboard user would otherwise lose their place.
  function navigateTo(id: string) {
    if (!id) return;
    focusDetail();
    jumpToThing(id, false);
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
    const found = list.findIndex((r) => r.thing.id === selID());
    const next = nextCursorIndex(found, delta, list.length);
    openThing(list[next].thing.id, true);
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
        openThing(list[i].thing.id, true);
        return;
      }
    }
  }

  function setQuery(value: string) {
    setSearch({ [Param.query]: value || null }, { replace: true });
  }
  // onFindInput drives the find box. findText is the box's synchronous value;
  // setQuery mirrors it to the URL. The router commits a setSearchParams write
  // through a transition (async), so binding the input's value directly to query()
  // can revert a keystroke before the URL catches up — findText avoids that, and
  // an external q change (Back/Forward, Esc-clear) flows back via on(query) above.
  function onFindInput(value: string) {
    setFindText(value);
    setQuery(value);
  }
  function setShowAll(value: boolean) {
    setSearch({ [Param.all]: allParam(value) }, { replace: true });
  }

  // toggleList flips one value in a comma-joined multi-value lens param (status
  // or a facet's f.<key>), dropping the param entirely when it empties so a bare
  // list route stays clean. replace so chip flipping doesn't stack history, the
  // way the find box and the done/canceled toggle don't.
  function toggleList(param: string, current: string[], value: string) {
    const next = current.includes(value) ? current.filter((v) => v !== value) : [...current, value];
    setSearch({ [param]: next.length > 0 ? next.join(",") : null }, { replace: true });
  }
  function toggleStatus(value: string) {
    toggleList(Param.status, lenses().status, value);
  }
  function toggleSubtype(value: string) {
    toggleList(Param.subtype, lenses().subtype, value);
  }
  function toggleFacet(key: string, value: string) {
    toggleList(facetParam(key), lenses().facets[key] ?? [], value);
  }

  // jumpById routes through the canonical /thing/<id> entry, which resolves the
  // thing's scope server-side — so a palette jump lands correctly wherever the
  // thing lives, even outside the current scope. push (not replace) so Back
  // returns to where the palette was opened.
  function jumpById(id: string) {
    navigate(canonicalThingPath(id));
  }

  // --- keyboard routing (app.go handleKey + tree.go Update) ---
  function onKeyDown(e: KeyboardEvent) {
    // Cmd-K / Ctrl-K toggles the command palette from anywhere — even while the
    // find box or a result list is focused — so it's handled before the overlay
    // and input gates below. The palette owns its own keys once open (it stops
    // them propagating here).
    if ((e.metaKey || e.ctrlKey) && (e.key === "k" || e.key === "K")) {
      e.preventDefault();
      const open = !showPalette();
      if (open) setShowHelp(false); // don't stack the palette on top of help
      setShowPalette(open);
      return;
    }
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
        setShowAll(!showAll());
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
    setFindText("");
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
            placeholder="/ search title + body…"
            aria-label="Search things by title and body"
            value={findText()}
            onInput={(e) => onFindInput(e.currentTarget.value)}
          />
          <label class={styles.toggle}>
            <input type="checkbox" checked={showAll()} onChange={(e) => setShowAll(e.currentTarget.checked)} />
            done/canceled
          </label>
          <Show when={(metaData()?.scopes?.length ?? 0) > 0}>
            <select
              class={styles.scope}
              value={scope()}
              onChange={(e) => selectScope(e.currentTarget.value)}
              aria-label="Filter the tree to a project"
              title="filter the tree to a project"
            >
              <option value="">all projects</option>
              <For each={metaData()?.scopes}>{(s) => <option value={s}>{s}</option>}</For>
            </select>
          </Show>
          <button class={styles.cmdkBtn} onClick={() => setShowPalette(true)} title="jump / search (⌘K)">
            ⌘K
          </button>
          <button class={styles.helpBtn} onClick={() => setShowHelp(true)} title="show keys">
            ?
          </button>
        </div>
      </header>
      <Show when={error()}>
        {(message) => (
          <div class={styles.disconnected} role="status" aria-live="polite">
            <div>
              <strong>server stopped — reconnecting…</strong>
              <span>{message()}</span>
            </div>
            {/* No close button: window.close() silently no-ops for a tab the OS
                (not a script) opened — which is how `things web` launches it — so
                a button that looks like it closes the tab but doesn't would mislead.
                Guide the manual close instead. */}
            <span class={styles.dismissHint}>you can close this tab</span>
          </div>
        )}
      </Show>
      <div class={styles.chipBar} role="group" aria-label="filters">
        {/* The status filter matches by frontier (forest.ts statusInSet compares
            against effective()), so its chips are fed from db.Frontiers() — the
            derived vocabulary (ready/blocked/reviewable + the raw statuses) — not
            db.ValidStatuses(). One writer: the chips and the matcher share it, so
            a vocabulary change in the enum flows through as data with no UI edit. */}
        <ChipGroup label="status" values={metaData()?.frontiers ?? []} selected={lenses().status} onToggle={toggleStatus} />
        {/* subtype is a locked-vocab lens like status; its chip vocabulary is
            derived client-side from the distinct subtypes on the loaded forest. */}
        <ChipGroup label="subtype" values={subtypeVocab()} selected={lenses().subtype} onToggle={toggleSubtype} />
        {/* One group per declared facet. /api/meta owns the keys; deriveFacetVocab
            derives values present anywhere in the forest — every node, regardless
            of filter/expand. */}
        <For each={facetVocab()}>
          {(facet) => (
            <ChipGroup
              label={facet.key}
              values={facet.values}
              selected={activeFacets()[facet.key] ?? []}
              onToggle={(value) => toggleFacet(facet.key, value)}
            />
          )}
        </For>
      </div>
      <div class={styles.body}>
        <aside class={styles.treePane} aria-label="work list">
          <div class={styles.paneTitle}>
            <span>Review queue</span>
            <span>{rows().length} visible</span>
          </div>
          <Tree
            rows={rows()}
            selID={selID()}
            freshSorted={flat().freshSorted}
            firstMatchId={firstMatchId()}
            onSelect={(id) => openThing(id, false)}
            onToggle={toggleCollapsed}
          />
        </aside>
        <article class={styles.detailPane} ref={detailPaneEl} tabindex={-1} aria-label="selected work detail">
          <Show when={loaded()} fallback={<div class={styles.empty}>loading…</div>}>
            <Detail
              id={selID()}
              row={selectedRow()}
              clock={clock()}
              version={dataVersion()}
              onChanged={poll}
              onNavigate={navigateTo}
            />
          </Show>
        </article>
      </div>
      <Show when={showHelp()}>
        <HelpOverlay onClose={() => setShowHelp(false)} />
      </Show>
      <Show when={showPalette()}>
        <CommandPalette scope={scope()} onClose={() => setShowPalette(false)} onJump={jumpById} />
      </Show>
      {/* The matched leaf route renders here. The list routes render nothing
          (their state is read from the URL above); /thing/<id> renders
          ThingRedirect, which resolves the scope and navigates away. */}
      {props.children}
    </div>
  );
}
