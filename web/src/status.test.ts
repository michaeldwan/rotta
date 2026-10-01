import { describe, it, expect } from "vitest";
import { isTerminal, classifyError, reactionOf, asConflict, type Effect } from "./status";
import { ApiRequestError } from "./api";
import { tid } from "./fixtureIds";

describe("isTerminal", () => {
  const terminal = ["done", "canceled"];

  it("is true for a terminal status", () => {
    expect(isTerminal("done", terminal)).toBe(true);
    expect(isTerminal("canceled", terminal)).toBe(true);
  });

  it("is false for a live status", () => {
    expect(isTerminal("open", terminal)).toBe(false);
  });

  it("never hardcodes — an empty terminal set makes nothing terminal", () => {
    expect(isTerminal("done", [])).toBe(false);
  });
});

describe("classifyError", () => {
  it("maps a 409 conflict to the live current status for reconciliation", () => {
    const err = new ApiRequestError(
      'status conflict: expected "open", current is "done"',
      "conflict",
      { expected: "open", current: "done" },
      409,
    );
    const outcome = classifyError(err);
    expect(outcome).toEqual({
      kind: "conflict",
      current: "done",
      message: 'status conflict: expected "open", current is "done"',
    });
  });

  it("tolerates a conflict missing detail by recovering to an empty current", () => {
    const err = new ApiRequestError("status conflict", "conflict", undefined, 409);
    const outcome = classifyError(err);
    expect(outcome).toEqual({ kind: "conflict", current: "", message: "status conflict" });
  });

  it("maps a validation gate error (missing terminal message) to a readable error", () => {
    const err = new ApiRequestError("message required to close", "validation", {}, 400);
    const outcome = classifyError(err);
    expect(outcome).toEqual({ kind: "error", message: "message required to close" });
  });

  it("maps a non-API error to its message", () => {
    const outcome = classifyError(new Error("network down"));
    expect(outcome).toEqual({ kind: "error", message: "network down" });
  });

  it("stringifies a non-Error throw", () => {
    const outcome = classifyError("boom");
    expect(outcome).toEqual({ kind: "error", message: "boom" });
  });
});

describe("reactionOf", () => {
  const thing = {
    id: tid("1"),
    title: "x",
    body: "",
    status: "canceled",
    type: "note",
    created_at: "2026-06-26T00:00:00.000Z",
    updated_at: "2026-06-26T00:00:00.000Z",
  } as const;

  it("success reconciles: no notice, reload so props.current catches up, no effects on a plain write", () => {
    expect(reactionOf({ ok: true, data: thing })).toEqual({
      notice: null,
      reload: true,
      effects: [],
    });
  });

  it("success carries the cascade effects through for display", () => {
    const effects: Effect[] = [
      {
        record: { id: tid("2"), title: "child", status: "canceled", type: "task" },
        relation: "cascaded_descendant",
      },
    ];
    const reaction = reactionOf({ ok: true, data: { ...thing, effects } });
    expect(reaction.effects).toEqual(effects);
  });

  it("conflict recovers: shows the changed-under-you notice and reloads to the live value", () => {
    const error = new ApiRequestError(
      'status conflict: expected "open", current is "done"',
      "conflict",
      { expected: "open", current: "done" },
      409,
    );
    const reaction = reactionOf({ ok: false, error });
    expect(reaction.reload).toBe(true);
    expect(reaction.effects).toEqual([]);
    expect(reaction.notice).toEqual({
      kind: "conflict",
      current: "done",
      message: 'status conflict: expected "open", current is "done"',
    });
  });

  it("gate error surfaces without reloading: the row is unchanged, nothing to reconcile", () => {
    const error = new ApiRequestError("message required to close", "validation", {}, 400);
    const reaction = reactionOf({ ok: false, error });
    expect(reaction.reload).toBe(false);
    expect(reaction.effects).toEqual([]);
    expect(reaction.notice).toEqual({ kind: "error", message: "message required to close" });
  });
});

describe("asConflict", () => {
  it("narrows a conflict to the typed conflict object", () => {
    expect(asConflict({ kind: "conflict", current: "done", message: "x" })).toEqual({
      kind: "conflict",
      current: "done",
      message: "x",
    });
  });

  it("returns undefined for an error notice or null", () => {
    expect(asConflict({ kind: "error", message: "x" })).toBeUndefined();
    expect(asConflict(null)).toBeUndefined();
  });
});
