import {
  createSignal,
  createMemo,
  createEffect,
  createResource,
  on,
  onMount,
  onCleanup,
  Show,
  batch,
  ErrorBoundary,
} from "solid-js";
import { Router, Route, useLocation, useSearchParams, useNavigate } from "@solidjs/router";
import type { BackupStatus, Forest } from "./types";
import {
  BACKUP_POLL_MS,
  fetchForest,
  fetchVersion,
  fetchMeta,
  fetchServerStatus,
  fetchThing,
} from "./api";
import {
  listRows,
  buildRow,
  findNode,
  countWork,
  nextClaimExpiry,
  nextCursorIndex,
  resolveRowIndex,
  type WorkRow,
} from "./forest";
import {
  projectPath,
  thingPath,
  parseThingId,
  parseRoute,
  lensQuery,
  parseLenses,
  type Lenses,
  type ProjectRef,
} from "./route";
import { Header } from "./components/Header";
import { WorkList } from "./components/WorkList";
import { Detail } from "./components/Detail";
import { HelpOverlay } from "./components/HelpOverlay";
import { CommandPalette } from "./components/CommandPalette";
import { Specimen } from "./components/Specimen";
import { ProjectList } from "./components/ProjectList";
import styles from "./App.module.css";

// Poll for committed changes every 500ms.
const POLL_MS = 500;
// Redraw cadence so relative timestamps ("2m ago") advance while data is
// unchanged.
const REDRAW_MS = 30_000;

// App wires the URL grammar to the pages. State lives in the URL: the project and
// the focused thing are the path; the lenses (subtype, tags) are query params
// (see route.ts). Root is the Router's root layout so it stays mounted across
// every route: / shows the project list, and a project's routes show its Shell,
// keyed by the project so moving to another one starts it fresh. Within a
// project, selecting a thing never tears down the poll loop or the loaded forest.
export function App() {
  // The graph's specimen sheet, at /_specimen. Dev-only and checked before the
  // router: `import.meta.env.DEV` is a compile-time constant, so the whole sheet and
  // its fixtures are dropped from the production bundle the server serves.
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
      <Router root={Root}>
        {/* Every path: a project's name can hold slashes, so Root reads the path
            itself with route.ts's grammar rather than through route params. */}
        <Route path="*" component={() => null} />
      </Router>
    </ErrorBoundary>
  );
}

// Root picks the page for the route: the project list at /, or the project's
// dashboard.
function Root() {
  const location = useLocation();
  // The project's name is the key, so moving between a project's own routes (a
  // new focused thing) leaves it unchanged and the Shell mounted.
  const project = createMemo(() => parseRoute(location.pathname).project ?? "");
  return (
    <Show when={project()} keyed fallback={<ProjectList />}>
      {(name) => <Shell project={name} />}
    </Show>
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

function Shell(props: { project: ProjectRef }) {
  const location = useLocation();
  // routeId is the raw thing position of the path, after the project's `-`.
  const routeId = createMemo(() => parseRoute(location.pathname).id);
  // Read-only: nothing in the shell writes a query param. The two surviving lens
  // params still narrow the list, but no UI sets them — a lens comes from the URL
  // a link carried.
  const [search] = useSearchParams();
  const navigate = useNavigate();

  // Route-derived state — the single source of truth. The project and the
  // focused thing are the path; the lenses are query params. The project is fixed
  // for the Shell's life: Root starts a new one for another project.
  const project = props.project;
  const selID = () => parseThingId(routeId());
  // lenses decodes the query-param half of the URL (route.ts owns the grammar).
  const lenses = createMemo<Lenses>(() => parseLenses(search));

  const [forest, setForest] = createSignal<Forest>([]);
  const [error, setError] = createSignal<string | null>(null);
  const [loaded, setLoaded] = createSignal(false);
  // -1 can't equal any real data_version, so the first poll always loads.
  let watermark = -1;
  // When the soonest claim in the loaded forest expires. Expiry writes nothing,
  // so poll reloads at this time even when the watermark hasn't moved.
  let claimExpiry: number | undefined;

  const [meta] = createResource(() => fetchMeta(project));
  // metaData reads the meta resource guarded: reading an errored resource
  // re-throws, so a transient /api/meta failure would otherwise crash through the
  // controls that read it. undefined while loading or after a failure — every
  // reader already tolerates an absent vocabulary.
  const metaData = () => (meta.error ? undefined : meta());
  // backup is this project's entry in /_/status. A failed read keeps the last
  // one: the disconnected banner already says when the server is gone.
  const [backup, setBackup] = createSignal<BackupStatus | undefined>();
  function pollBackup() {
    fetchServerStatus()
      .then((status) =>
        setBackup(status.backups.find((b) => "project" in b && b.project === project)),
      )
      .catch(() => undefined);
  }
  const [showHelp, setShowHelp] = createSignal(false);
  const [showPalette, setShowPalette] = createSignal(false);

  // Bumped on the redraw tick to re-evaluate relative-time memos without a reload.
  const [clock, setClock] = createSignal(0);
  // Bumped on every applied load, so the detail pane refetches the selected thing
  // when the data changes or a claim expires (not only when the selection moves).
  const [dataVersion, setDataVersion] = createSignal(0);

  // rows is the ranked list: every live root, in the server's order, narrowed by
  // the active lenses, with each one's live child plans under it. A plan's tasks
  // and notes are still not rows — they stay in its progress strip and its graph.
  const rows = createMemo<WorkRow[]>(() =>
    listRows(forest(), { subtype: lenses().subtype, tags: lenses().tags }),
  );
  // The header counters, derived client-side from the loaded forest — every node at
  // any depth, terminal things excluded.
  const counts = createMemo(() => countWork(forest()));

  // selectedRow is the focused thing's derived row, looked up over the whole
  // forest rather than the visible rows: a plan's children are not rows, so the
  // detail pane would otherwise lose its state and progress line the moment you
  // focused one. undefined when the thing isn't in the loaded forest at all (the
  // detail pane still fetches it by id, so it renders regardless).
  const selectedRow = createMemo<WorkRow | undefined>(() => {
    const node = findNode(forest(), selID());
    return node ? buildRow(node) : undefined;
  });

  function reportError(e: unknown) {
    setError(errorText(e));
  }

  // load fetches the forest and applies it, then bumps dataVersion so the detail
  // pane refetches the selected thing too.
  function load(): Promise<void> {
    return fetchForest(project)
      .then((f) => {
        claimExpiry = nextClaimExpiry(f);
        batch(() => {
          setForest(f);
          setLoaded(true);
          setError(null);
          setDataVersion((n) => n + 1);
        });
      })
      .catch(reportError);
  }

  // poll reads the watermark and reloads the forest only when it advanced or a
  // claim it shows has expired. Selection and scroll survive because the load
  // only swaps the data — the focus lives in the URL, untouched by a reload.
  function poll() {
    fetchVersion(project)
      .then((v) => {
        setError(null);
        const expired = claimExpiry !== undefined && Date.now() >= claimExpiry;
        if (v === watermark && !expired) return;
        watermark = v;
        claimExpiry = undefined;
        void load();
      })
      .catch(reportError);
  }

  // An imported thing's old 16-character id, or a unique prefix of it, in the URL
  // (a link from before the integer ids) is resolved and replaced by its integer id. The server does this
  // on a page load; this covers the dev server, which serves the SPA for any path.
  // An id that resolves to nothing leaves the project's list.
  createEffect(
    on(
      () => routeId(),
      (raw) => {
        if (raw === undefined || parseThingId(raw) !== undefined) return;
        fetchThing(project, raw)
          .then((thing) => {
            if (routeId() !== raw) return;
            navigate(thingPath(project, thing.id) + lensQuery(lenses()), { replace: true });
          })
          .catch(() => {
            if (routeId() === raw) navigate(projectPath(project), { replace: true });
          });
      },
    ),
  );

  // openThing focuses a thing by routing to its two-pane URL, carrying the active
  // lenses. replace=true is for keyboard cursor moves — they update the URL without
  // stacking a history entry per keystroke; a click pushes so Back returns to the
  // prior thing.
  function openThing(id: number, replace: boolean) {
    navigate(thingPath(project, id) + lensQuery(lenses()), { replace });
  }

  // navigateTo jumps to an edge neighbor. Focus lands on the stable detail pane
  // first: the clicked edge button unmounts when the pane refetches, dropping focus
  // to <body>, so a keyboard user would otherwise lose their place.
  function navigateTo(id: number) {
    focusDetail();
    openThing(id, false);
  }

  onMount(() => {
    poll();
    const pollTimer = setInterval(poll, POLL_MS);
    const redrawTimer = setInterval(() => setClock((c) => c + 1), REDRAW_MS);
    pollBackup();
    const backupTimer = setInterval(pollBackup, BACKUP_POLL_MS);
    window.addEventListener("keydown", onKeyDown);
    onCleanup(() => {
      clearInterval(pollTimer);
      clearInterval(redrawTimer);
      clearInterval(backupTimer);
      window.removeEventListener("keydown", onKeyDown);
    });
  });

  // --- selection movement (the list cursor) ---
  function moveCursor(delta: number) {
    const list = rows();
    if (list.length === 0) return;
    const found = resolveRowIndex(list, forest(), selID());
    const next = nextCursorIndex(found, delta, list.length);
    openThing(list[next].thing.id, true);
  }

  // cursorRow is the row the keyboard is on: the deepest open row containing the
  // selection, which is the selection's own row unless it's a task, a note, or a
  // subplan under something collapsed.
  function cursorRow(): { row: WorkRow; index: number } | undefined {
    const list = rows();
    const index = resolveRowIndex(list, forest(), selID());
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

  // --- keyboard routing ---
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
    // swallowed.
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
      // Arrow keys are the only cursor keys; h/l and j/k aren't aliases.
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
        project={project}
        counts={counts()}
        store={metaData()?.store}
        backup={backup()}
        onOpenPalette={openPalette}
      />
      <Show when={error()}>
        {(message) => (
          <div class={styles.disconnected} role="status" aria-live="polite">
            <div>
              <strong>server stopped — reconnecting…</strong>
              <span>{message()}</span>
            </div>
            {/* No close button: window.close() silently no-ops for a tab a
                script didn't open, so a button that looks like it closes the tab
                but doesn't would mislead. Guide the manual close instead. */}
            <span class={styles.dismissHint}>you can close this tab</span>
          </div>
        )}
      </Show>
      <div class={styles.body}>
        <aside class={styles.listPane} aria-label="work list">
          <WorkList
            rows={rows()}
            selID={selID()}
            clock={clock()}
            onSelect={(id) => openThing(id, false)}
          />
        </aside>
        <article
          class={styles.detailPane}
          ref={detailPaneEl}
          tabindex={-1}
          aria-label="selected work detail"
        >
          <Show when={loaded()} fallback={<div class={styles.empty}>loading…</div>}>
            <Detail
              project={project}
              id={selID()}
              row={selectedRow()}
              forest={forest()}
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
        <CommandPalette
          project={project}
          onClose={() => setShowPalette(false)}
          onJump={(id) => openThing(id, false)}
        />
      </Show>
    </div>
  );
}
