import { ApiRequestError } from "./api";
import type { StatusConflictDetail } from "./types.gen";

// Pure helpers behind the status control's write flow, split out so the
// optimistic-update and conflict-recovery logic is unit-testable without a DOM.

// isTerminal reports whether a target status requires a message to land. The set
// comes from db.TerminalStatuses via GET /api/meta — never hardcoded here.
export function isTerminal(status: string, terminal: readonly string[]): boolean {
  return terminal.includes(status);
}

// WriteError classifies a failed status write into what the UI surfaces.
// "conflict" carries the live status the row actually holds (recover to it);
// "error" carries a readable gate/validation message.
export type WriteError =
  | { kind: "conflict"; current: string; message: string }
  | { kind: "error"; message: string };

// classifyError maps a thrown write error onto a WriteError. A 409 conflict
// pulls the live status out of detail so the UI reconciles to the server value
// instead of clobbering; everything else (illegal transition, missing terminal
// message) is an "error" carrying the gate's own message.
export function classifyError(err: unknown): WriteError {
  if (err instanceof ApiRequestError && err.code === "conflict") {
    const detail = err.detail as StatusConflictDetail | undefined;
    const current = detail?.current ?? "";
    return { kind: "conflict", current, message: err.message };
  }
  const message = err instanceof Error ? err.message : String(err);
  return { kind: "error", message };
}

// asConflict narrows a WriteError to its conflict variant or undefined, so a
// `<Show when={asConflict(...)}>` callback receives the already-typed object
// (boolean Show conditions don't narrow the union).
export function asConflict(e: WriteError | null): Extract<WriteError, { kind: "conflict" }> | undefined {
  return e?.kind === "conflict" ? e : undefined;
}

// Reaction is the post-write state transition: clear the optimistic pending,
// surface a notice (or none on success), and whether to reload the forest so the
// select reconciles to the server value. Pure so the optimistic-update and
// conflict-recovery logic is unit-testable without a DOM.
export interface Reaction {
  notice: WriteError | null;
  reload: boolean;
}

// reactionOf classifies a settled write into its UI reaction. ok is the resolved
// success (reload so props.current catches up, no notice). A rejection is
// classified: a conflict reloads (recover to the live value) and shows the
// changed-under-you notice; any other error shows its message and does not
// reload (the row is unchanged, so there's nothing to reconcile).
export function reactionOf(result: { ok: true } | { ok: false; error: unknown }): Reaction {
  if (result.ok) return { notice: null, reload: true };
  const notice = classifyError(result.error);
  return { notice, reload: notice.kind === "conflict" };
}
