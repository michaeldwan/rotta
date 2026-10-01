import {
  createResource,
  createSignal,
  createEffect,
  onCleanup,
  Show,
  Switch,
  Match,
  For,
  batch,
} from "solid-js";
import { fetchMeta, writeStatus } from "../api";
import type { ProjectRef } from "../route";
import { isTerminal, reactionOf, asConflict, type WriteError, type Effect } from "../status";
import type { Status } from "../types";
import styles from "./StatusControl.module.css";

// effectRecord narrows an effect's untyped record to the id/title shape every
// effect carries. A status write can only produce cascaded_descendant and
// preserved_boundary, each naming a descendant; other relations (reparented_note)
// come from other writes and never reach this control. record is deliberately
// typed as an open object on the wire, so the title stays optional here rather
// than assumed.
function effectRecord(effect: Effect): { id?: number; title?: string } {
  return (effect.record ?? {}) as { id?: number; title?: string };
}

// effectLabel renders one cascade effect as a short line: the closed thing's
// title and id when it has a title, else its bare id.
export function effectLabel(effect: Effect): string {
  const { id, title } = effectRecord(effect);
  const ref = id === undefined ? "" : `#${id}`;
  return title ? `${title} (${ref})` : ref;
}

// EffectsList renders what else closed as a cascade of this write (e.g. a
// cancel closing open child_of descendants). Renders nothing when there are no
// effects — a write that triggers no cascade leaves the control unchanged.
export function EffectsList(props: { effects: readonly Effect[] }) {
  return (
    <Show when={props.effects.length > 0}>
      <ul class={styles.effects}>
        <For each={props.effects}>
          {(effect) => <li class={styles.effectItem}>closed {effectLabel(effect)}</li>}
        </For>
      </ul>
    </Show>
  );
}

interface StatusControlProps {
  project: ProjectRef;
  id: number;
  // current is the observed status the compare-and-swap guards on (sent as `from`).
  current: Status;
  // onChanged asks the parent to refresh now so the optimistic status reconciles
  // with the server value without waiting out the poll interval.
  onChanged: () => void;
}

// StatusControl is the detail-pane affordance for changing a thing's status. It
// lists the real statuses (from api/meta), writes with a
// compare-and-swap on the observed status, applies the change optimistically,
// and surfaces a 409 conflict (changed-under-you) instead of clobbering.
export function StatusControl(props: StatusControlProps) {
  const [meta] = createResource(() => fetchMeta(props.project));
  // metaData guards the read (reading an errored resource re-throws); the readers
  // below tolerate an absent vocabulary, so undefined-on-error degrades gracefully
  // rather than taking down the detail pane. Same pattern as App's metaData.
  const metaData = () => (meta.error ? undefined : meta());

  // pending is the optimistic target while the write is in flight; the select
  // shows it immediately and it clears once the parent reload brings the real
  // value through props.current.
  const [pending, setPending] = createSignal<Status | null>(null);
  // transient is the one failure notice on screen — a 409 conflict or a gate
  // error — cleared before each new attempt.
  const [transient, setTransient] = createSignal<WriteError | null>(null);
  // effects is the cascade a successful write reported (e.g. a cancel closing
  // open child_of descendants) — cleared before each new attempt, same as
  // transient.
  const [effects, setEffects] = createSignal<readonly Effect[]>([]);
  // draft holds a chosen terminal target while its required message is collected;
  // the inline message field shows while it's set.
  const [draft, setDraft] = createSignal<Status | null>(null);
  const [message, setMessage] = createSignal("");
  let messageInput: HTMLInputElement | undefined;
  let selectEl: HTMLSelectElement | undefined;

  const displayStatus = () => pending() ?? props.current;

  // Drive the native select's value from displayStatus(). A native <select>'s
  // value changes when the user picks, but a reactive `selected` binding only
  // re-writes the DOM when its computed value changes — so backing out of a pick
  // (cancelTerminal, or a no-op reselect) wouldn't pull the select back. Writing
  // selectEl.value here reconciles unconditionally on every displayStatus tick.
  // Reading meta() makes the effect re-run once the For-rendered options exist,
  // so setting .value before the options mount can't leave it stuck on option 0.
  createEffect(() => {
    const status = displayStatus();
    const ready = !!metaData();
    // queueMicrotask defers to after the For has appended/updated its options for
    // this same meta() change, so the assignment never races option insertion.
    queueMicrotask(() => {
      if (selectEl && ready) selectEl.value = status;
    });
  });

  // disposed guards the post-await writes: navigating to another thing (the keyed
  // Show in Detail) disposes this component while a write may still be in flight.
  let disposed = false;
  onCleanup(() => {
    disposed = true;
  });

  async function submit(target: Status, msg: string) {
    const from = props.current;
    batch(() => {
      setTransient(null);
      setEffects([]);
      setPending(target);
    });
    let result: Parameters<typeof reactionOf>[0];
    try {
      const data = await writeStatus(props.project, props.id, {
        status: target,
        from,
        ...(msg === "" ? {} : { message: msg }),
      });
      result = { ok: true, data };
    } catch (error) {
      result = { ok: false, error };
    }
    if (disposed) return;
    const { notice, reload, effects: cascaded } = reactionOf(result);
    batch(() => {
      setPending(null);
      setTransient(notice);
      setEffects(cascaded);
    });
    if (reload) props.onChanged();
  }

  function onPick(target: Status) {
    if (target === props.current) return;
    // Terminal targets need a message (the db gate), so collect one first.
    if (isTerminal(target, metaData()?.terminal ?? [])) {
      batch(() => {
        setTransient(null);
        setDraft(target);
        setMessage("");
      });
      queueMicrotask(() => messageInput?.focus());
      return;
    }
    void submit(target, "");
  }

  function confirmTerminal() {
    const target = draft();
    if (!target) return;
    void submit(target, message());
    setDraft(null);
  }

  function cancelTerminal() {
    // The user moved the native select to the terminal target by picking it;
    // backing out must restore the displayed value (the createEffect reasserts it,
    // but the value didn't change, so reset it directly here).
    batch(() => {
      setDraft(null);
      setMessage("");
    });
    if (selectEl) selectEl.value = displayStatus();
  }

  return (
    <div class={styles.control}>
      <div class={styles.row}>
        <label class={styles.label} for="status-select">
          status
        </label>
        <select
          ref={selectEl}
          id="status-select"
          class={styles.select}
          disabled={!!pending()}
          onChange={(e) => onPick(e.currentTarget.value as Status)}
        >
          <For each={metaData()?.statuses ?? []}>{(s) => <option value={s}>{s}</option>}</For>
        </select>
        <Show when={pending()}>
          <span class={styles.pending}>saving…</span>
        </Show>
      </div>

      <Show when={draft()}>
        {(target) => (
          <div class={styles.terminal}>
            <span id="terminal-msg-label" class={styles.terminalLabel}>
              {target()} requires a message:
            </span>
            <input
              ref={messageInput}
              class={styles.message}
              aria-labelledby="terminal-msg-label"
              value={message()}
              placeholder="why it's closing…"
              onInput={(e) => setMessage(e.currentTarget.value)}
              onKeyDown={(e) => {
                // Keep the global tree-nav handler from firing while typing the
                // message; Enter confirms, Esc cancels.
                e.stopPropagation();
                if (e.key === "Enter") confirmTerminal();
                else if (e.key === "Escape") cancelTerminal();
              }}
            />
            <button class={styles.confirm} onClick={confirmTerminal}>
              confirm
            </button>
            <button class={styles.cancel} onClick={cancelTerminal}>
              cancel
            </button>
          </div>
        )}
      </Show>

      {/* The conflict notice reverses a value the user just set, so announce it. */}
      <div role="status" aria-live="assertive">
        <Switch>
          <Match when={asConflict(transient())}>
            {(c) => (
              <div class={styles.conflict}>
                changed under you — now <strong>{c().current || "a different status"}</strong>. Your
                change was not applied; pick again from the current value.
              </div>
            )}
          </Match>
          <Match when={transient()}>
            {(notice) => <div class={styles.gateError}>{notice().message}</div>}
          </Match>
        </Switch>
        <EffectsList effects={effects()} />
      </div>
    </div>
  );
}
