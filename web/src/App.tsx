import { createSignal, createMemo, createEffect, createResource, on, onMount, onCleanup, Show, batch, ErrorBoundary } from "solid-js";
import { Router, Route, Navigate, useParams, useSearchParams, useNavigate, type RouteSectionProps } from "@solidjs/router";
import type { Forest } from "./types.gen";
import { fetchForest, fetchVersion, fetchMeta, fetchThingScope } from "./api";
import {
  listRows,
  buildRow,
  findNode,
  countWork,
  nextCursorIndex,
  resolveRowIndex,
  type WorkRow,
} from "./forest";
import { scopePath, thingPath, canonicalThingPath, lensQuery, parseLenses, type Lenses } from "./route";
import { Header } from "./components/Header";
import { WorkList } from "./components/WorkList";
import { Detail } from "./components/Detail";
import { HelpOverlay } from "./components/HelpOverlay";
import { CommandPalette } from "./components/CommandPalette";
import { Specimen } from "./components/Specimen";
import styles from "./App.module.css";

// Poll cadence -- internal/tui/app.go's pollInterval. A committed change reaches
// the view within about 500ms.
const POLL_MS = 500;
// Redraw cadence so relative timestamps ("2m ago") advance while data is
// unchanged — internal/tui/app.go's redrawInterval (30s).
const REDRAW_MS = 30_000;

// App wires the URL grammar to the shell. State lives in the URL: the scope and
// the focused thing are the path; the lenses (subtype, tags) are query params
// (see route.ts). Shell is the Router root layout so it stays mounted across
// every route — selecting a thing never tears down the poll loop or the loaded
// forest. /thing/<id> is the canonical entry:
// it resolves the thing's scope server-side and redirects into the two-pane URL.
export function App() {
  // The graph's specimen sheet, at /_specimen. Dev-only and checked before the
  // router: `import.meta.env.DEV` is a compile-time constant, so the whole sheet and
  // its fixtures are dropped from the production bundle that `things web` embeds.
  // The check is not reactive, which is what it wants to be — the sheet is a page
  // you load, not a view you navigate into.
  if (import.meta.env.DEV && window.location.pathname === "/_specimen") return <Specimen />;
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
  // Read-only: nothing in the shell writes a query param. The two surviving lens
  // params still narrow the list, but no UI sets them — a lens comes from the URL
  // a link carried.
  const [search] = useSearchParams();
  const navigate = useNavigate();

  // Route-derived state — the single source of truth. Scope and the focused
  // thing are the path; the lenses are query params. A scope id carries ':' and
  // '/', so it rides the path percent-encoded and decodes back out here.
  const scope = () => (routeParams.scope ? decodeURIComponent(routeParams.scope) : "");
  const selID = () => routeParams.thingId ?? "";
  // lenses decodes the query-param half of the URL (route.ts owns the grammar).
  const lenses = createMemo<Lenses>(() => parseLenses(search));

  const [forest, setForest] = createSignal<Forest>([]);
  // forestScope is the scope the loaded forest belongs to (null before the first
  // load). The forest signal still holds the previous scope's data during the
  // async window after a scope change, so the rendered list gates on this matching
  // the current route scope — otherwise a set scope would briefly show the prior
  // scope's (or all) things (the cross-scope leak).
  const [forestScope, setForestScope] = createSignal<string | null>(null);
  const [error, setError] = createSignal<string | null>(null);
  const [loaded, setLoaded] = createSignal(false);
  // -1 can't equal any real data_version, so the first poll always loads
  // (app.go's watermark: -1 sentinel).
  let watermark = -1;

  const [meta] = createResource(fetchMeta);
  // metaData reads the meta resource guarded: reading an errored resource
  // re-throws, so a transient /api/meta failure would otherwise crash through the
  // controls that read it. undefined while loading or after a failure — every
  // reader already tolerates an absent vocabulary.
  const metaData = () => (meta.error ? undefined : meta());
  // currentForest is the forest only when it belongs to the current route scope;
  // [] during the post-scope-change load window so no stale/other-scope rows
  // render. Everything downstream reads this, keeping the rendered list
  // consistent with the route scope.
  const currentForest = createMemo<Forest>(() => (forestScope() === scope() ? forest() : []));
  const [showHelp, setShowHelp] = createSignal(false);
  const [showPalette, setShowPalette] = createSignal(false);

  // Bumped on the redraw tick to re-evaluate relative-time memos without a reload.
  const [clock, setClock] = createSignal(0);
  // The last applied watermark, exposed reactively so the detail pane refetches
  // the selected thing when the data changes (not only when the selection moves).
  const [dataVersion, setDataVersion] = createSignal(0);

  // rows is the ranked list: every live root, in the server's order, narrowed by
  // the active lenses, with each one's live child plans under it. A plan's tasks
  // and notes are still not rows — they stay in its progress strip and its graph.
  const rows = createMemo<WorkRow[]>(() =>
    listRows(currentForest(), { subtype: lenses().subtype, tags: lenses().tags }),
  );
  // The header counters, derived client-side from the loaded forest — every node at
  // any depth, terminal things excluded.
  const counts = createMemo(() => countWork(currentForest()));

  // selectedRow is the focused thing's derived row, looked up over the whole
  // forest rather than the visible rows: a plan's children are not rows, so the
  // detail pane would otherwise lose its state and progress line the moment you
  // focused one. undefined when the thing isn't in the loaded forest at all (the
  // detail pane still fetches it by id, so it renders regardless).
  const selectedRow = createMemo<WorkRow | undefined>(() => {
    const node = findNode(currentForest(), selID());
    return node ? buildRow(node) : undefined;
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
  // the data — the focus lives in the URL, untouched by a reload.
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
  // The resolves are async, so a rapid second jump (e.g. holding the down arrow
  // in the all-scopes view) must win even if it resolves first: pendingJump records the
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

  // --- selection movement (the list cursor) ---
  function moveCursor(delta: number) {
    const list = rows();
    if (list.length === 0) return;
    const found = resolveRowIndex(list, currentForest(), selID());
    const next = nextCursorIndex(found, delta, list.length);
    openThing(list[next].thing.id, true);
  }

  // cursorRow is the row the keyboard is on: the deepest open row containing the
  // selection, which is the selection's own row unless it's a task, a note, or a
  // subplan under something collapsed.
  function cursorRow(): { row: WorkRow; index: number } | undefined {
    const list = rows();
    const index = resolveRowIndex(list, currentForest(), selID());
    return index < 0 ? undefined : { row: list[index], index };
  }

  // ArrowRight steps into the row under the cursor: its first subplan is the next
  // row down, since listRows is depth-first. Nothing happens on a row that holds
  // none.
  function descend() {
    const at = cursorRow();
    if (!at) return;
    const below = rows()[at.index + 1];
    if (below && below.depth > at.row.depth) openThing(below.thing.id, true);
  }

  // ArrowLeft steps out to the parent of the row under the cursor.
  function ascend() {
    const at = cursorRow();
    if (!at) return;
    const list = rows();
    for (let i = at.index - 1; i >= 0; i--) {
      if (list[i].depth < at.row.depth) {
        openThing(list[i].thing.id, true);
        return;
      }
    }
  }

  // openPalette is the single entry to the palette — the header button, ⌘K and `/`
  // all land here. It closes help first so the two never stack.
  function openPalette() {
    setShowHelp(false);
    setShowPalette(true);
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
    // Cmd-K / Ctrl-K toggles the command palette from anywhere — even while a text
    // field or a result list is focused — so it's handled before the overlay and
    // input gates below. The palette owns its own keys once open (it stops them
    // propagating here).
    if ((e.metaKey || e.ctrlKey) && (e.key === "k" || e.key === "K")) {
      e.preventDefault();
      if (showPalette()) setShowPalette(false);
      else openPalette();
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
    // While a text field is focused, keystrokes belong to it. Gating on the focused
    // element (not a separate signal) keeps the one source of truth the DOM already
    // holds, so nav keys can't fire against the list while the user is typing.
    if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return;
    // A focused <select> (the status control) owns its own arrow/typeahead keys;
    // don't let tree-nav hijack them.
    if (e.target instanceof HTMLSelectElement) return;
    switch (e.key) {
      case "ArrowDown":
        e.preventDefault();
        moveCursor(1);
        break;
      case "ArrowUp":
        e.preventDefault();
        moveCursor(-1);
        break;
      // The horizontal arrows are back now that the list nests child plans. h/l
      // and j/k stay gone — arrow keys are the only cursor keys, not a
      // TUI-ported alias for them.
      case "ArrowRight":
        e.preventDefault();
        descend();
        break;
      case "ArrowLeft":
        e.preventDefault();
        ascend();
        break;
      case "/":
        e.preventDefault();
        openPalette();
        break;
      case "?":
        e.preventDefault();
        setShowHelp(true);
        break;
    }
  }

  // detailPaneEl is the focus anchor for edge-click navigation (navigateTo). It's
  // a stable tabindex=-1 container, so focusing it survives the detail refetch
  // that unmounts the clicked edge button.
  let detailPaneEl: HTMLElement | undefined;
  function focusDetail() {
    queueMicrotask(() => detailPaneEl?.focus());
  }

  return (
    <div class={styles.app}>
      <Header
        scope={scope()}
        scopes={metaData()?.scopes ?? []}
        counts={counts()}
        store={metaData()?.store}
        onOpenPalette={openPalette}
        onSelectScope={selectScope}
      />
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
      <div class={styles.body}>
        <aside class={styles.listPane} aria-label="work list">
          <WorkList rows={rows()} selID={selID()} clock={clock()} onSelect={(id) => openThing(id, false)} />
        </aside>
        <article class={styles.detailPane} ref={detailPaneEl} tabindex={-1} aria-label="selected work detail">
          <Show when={loaded()} fallback={<div class={styles.empty}>loading…</div>}>
            <Detail
              id={selID()}
              row={selectedRow()}
              forest={currentForest()}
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
