import { isClosed, type ListThing } from "#domain/Thing";
import {
  doneToast,
  refusedText,
  refusedToast,
  WriteDone,
  WriteRefused,
  WriteRequest,
} from "#domain/Write";
import { SendWrite } from "#queries/SendWrite";
import { ThingList } from "#queries/ThingList";
import { Shell, ShellAction } from "#shell/Shell";
import { Command, Component, UiSchema } from "@effect/ui";
import { Dialog } from "@effect/ui-kit";
import { Html } from "@effect/ui/html";
import { Schema } from "effect";
import { AsyncResult } from "effect/reactivity";

// Capture, on C: a note, task or plan, with a title, an optional body, what
// it goes under (an open plan, or nothing, which puts a note in the inbox)
// and an optional subtype. Cmd-Enter or Save saves, Escape or Discard throws
// the draft away.
//
// Save checks the draft and creates the thing (#queries/SendWrite). Capture
// stays open while the write is under way; once it lands the shell's toast
// says so, with no Undo, and the new thing opens. A refusal keeps the draft
// and says why under the form.

export const CaptureType = Schema.Literals(["note", "task", "plan"]);
export type CaptureType = typeof CaptureType.Type;

export const CaptureProps = Schema.Struct({
  project: Schema.String,
  /** The plan capture opened under, or null for the inbox; the draft starts there. */
  initialParent: Schema.NullOr(Schema.Number),
});
export type CaptureProps = typeof CaptureProps.Type;

export const CaptureModel = Schema.Struct({
  type: CaptureType,
  title: Schema.String,
  body: Schema.String,
  /** The chosen plan's id, or null for none. */
  parent: Schema.NullOr(Schema.Number),
  subtype: Schema.String,
  /** A save was asked for, so problems with the draft show. */
  tried: Schema.Boolean,
  /** That saving is under way, or why the server refused it, as a line under the form. */
  notice: Schema.NullOr(Schema.String),
  /** A save is under way. */
  writing: Schema.Boolean,
});
export type CaptureModel = typeof CaptureModel.Type;

export const CaptureMessage = UiSchema.TaggedEnum({
  PickedType: { type: CaptureType },
  UpdatedTitle: { value: Schema.String },
  UpdatedBody: { value: Schema.String },
  ChangedParent: { value: Schema.String },
  UpdatedSubtype: { value: Schema.String },
  RequestedSave: {},
  ClickedDiscard: {},
  RequestedCloseCapture: {},
  SucceededSendWrite: { request: WriteRequest, done: WriteDone },
  FailedSendWrite: { request: WriteRequest, refused: WriteRefused },
});
export type CaptureMessage = typeof CaptureMessage.Type;

const types: ReadonlyArray<{ readonly type: CaptureType; readonly label: string }> = [
  { type: "note", label: "Note" },
  { type: "task", label: "Task" },
  { type: "plan", label: "Plan" },
];

const titlePlaceholder: Readonly<Record<CaptureType, string>> = {
  note: "What did you notice?",
  task: "What needs doing?",
  plan: "What should this plan achieve?",
};

/** The open plans a thing can be captured under, most recently changed first. */
export const capturePlans = (things: ReadonlyArray<ListThing>): ReadonlyArray<ListThing> =>
  things
    .filter((thing) => thing.type === "plan" && !isClosed(thing))
    .toSorted((a, b) => b.updated_at.localeCompare(a.updated_at) || b.id - a.id);

/** What is wrong with a draft, or null when it can be saved. */
export const captureProblem = (draft: CaptureModel): string | null => {
  if (draft.title.trim() === "") return "Give it a title.";
  if (draft.type === "task" && draft.parent === null) return "A task goes under a plan.";
  return null;
};

/** What saving the draft creates, as a sentence. */
export const captureSummary = (draft: CaptureModel): string => {
  const where =
    draft.parent !== null
      ? `under R${draft.parent}`
      : draft.type === "note"
        ? "in the inbox"
        : "with no parent";
  const subtype = draft.subtype.trim() === "" ? "" : ` (${draft.subtype.trim()})`;
  return `a ${draft.type}${subtype}, “${draft.title.trim()}”, ${where}`;
};

const CaptureDef = Html.component({
  name: "Capture",
  props: CaptureProps,
  model: CaptureModel,
  message: CaptureMessage,
  queries: {
    things: {
      query: ThingList,
      args: ({ props }) => ({ project: props.project }),
      restore: false,
    },
  },
  restore: false,
});

export const CaptureNoDeps = CaptureDef.make({
  init: ($) => ({
    type: "note",
    title: "",
    body: "",
    parent: $.props.initialParent,
    subtype: "",
    tried: false,
    notice: null,
    writing: false,
  }),
  update: {
    PickedType: ($, { type }) => $.evolve({ type, notice: null }),
    UpdatedTitle: ($, { value }) => $.evolve({ title: value, notice: null }),
    UpdatedBody: ($, { value }) => $.evolve({ body: value, notice: null }),
    ChangedParent: ($, { value }) =>
      $.evolve({ parent: value === "" ? null : Number(value), notice: null }),
    UpdatedSubtype: ($, { value }) => $.evolve({ subtype: value, notice: null }),
    RequestedSave: ($) => {
      if ($.model.writing) return $.model;
      if (captureProblem($.model) !== null) return $.evolve({ tried: true, notice: null });
      const { type, title, body, parent, subtype } = $.model;
      const request = WriteRequest.cases.Create.make({ type, title, body, parent, subtype });
      return $.evolve({
        tried: true,
        writing: true,
        notice: `Saving ${captureSummary($.model)}…`,
      }).run(
        SendWrite.make({ project: $.props.project, request }).pipe(
          Command.match({
            onSuccess: (done) => CaptureMessage.SucceededSendWrite({ request, done }),
            onFailure: (refused) => CaptureMessage.FailedSendWrite({ request, refused }),
          }),
        ),
      );
    },
    SucceededSendWrite: ($, { request, done }) => {
      const step = $.evolve({ writing: false, notice: null }).send(
        Shell,
        ShellAction.RequestedToast({ toast: doneToast(request, done, null) }),
      );
      const created = done.things[0];
      // Opening the new thing also closes capture.
      return created === undefined
        ? step.send(Shell, ShellAction.RequestedCloseOverlay())
        : step.send(Shell, ShellAction.RequestedOpenThing({ id: created.id }));
    },
    FailedSendWrite: ($, { request, refused }) =>
      $.evolve({ writing: false, notice: refusedText(request, refused) }).send(
        Shell,
        ShellAction.RequestedToast({ toast: refusedToast(request, refused) }),
      ),
    ClickedDiscard: ($) => $.send(Shell, ShellAction.RequestedCloseOverlay()),
    RequestedCloseCapture: ($) => $.send(Shell, ShellAction.RequestedCloseOverlay()),
  },
  view: (h, model) => {
    const list = AsyncResult.value(h.queries.things);
    const plans = list._tag === "Some" ? capturePlans(list.value.things) : [];
    // A parent the list doesn't hold as an open plan still shows, by its id.
    const parentKnown = model.parent === null || plans.some((plan) => plan.id === model.parent);
    const problem = model.tried ? captureProblem(model) : null;
    return Dialog(h, {
      props: { open: true },
      onEmit: {
        RequestedOpen: () => undefined,
        RequestedClose: () => CaptureMessage.RequestedCloseCapture(),
        Settled: () => undefined,
      },
      view: (dialog) =>
        h.div.class("overlay").children(
          dialog.portal(h.div)?.children(
            dialog.backdrop(h.div.class("scrim")),
            dialog.viewport(h.div.class("ovp")).children(
              dialog.popup(h.div.class("capwrap")).children(
                h.form
                  .class("cap")
                  .attr("aria-label", "Capture")
                  .on("submit", () => CaptureMessage.RequestedSave())
                  .on(
                    "keydown",
                    ({ key, ctrl, meta, composing }) =>
                      key === "Enter" && (ctrl || meta) && !composing
                        ? CaptureMessage.RequestedSave()
                        : undefined,
                    { preventDefault: true },
                  )
                  .children(
                    dialog.title(h.h2.class("ovl-sr")).children("Capture"),
                    h.div
                      .class("seg")
                      .attr("role", "group")
                      .attr("aria-label", "Type")
                      .children(
                        types.map(({ type, label }) =>
                          h.button
                            .key(type)
                            .attr("type", "button")
                            .class(model.type === type && "on")
                            .attr("aria-pressed", model.type === type ? "true" : "false")
                            .on("click", CaptureMessage.PickedType({ type }))
                            .children(label),
                        ),
                      ),
                    dialog
                      .initialFocus(h.input)
                      .class("ctitle")
                      .attr("type", "text")
                      .attr("aria-label", "Title")
                      .attr("placeholder", titlePlaceholder[model.type])
                      .attr("autocomplete", "off")
                      .attr("aria-invalid", problem === "Give it a title." ? "true" : undefined)
                      .value(model.title)
                      .on("input", ({ value }) => CaptureMessage.UpdatedTitle({ value })),
                    h.textarea
                      .attr("aria-label", "Body")
                      .attr("placeholder", "Details, links, what you already know (optional)")
                      .value(model.body)
                      .on("input", ({ value }) => CaptureMessage.UpdatedBody({ value })),
                    h.div.class("crow").children(
                      h.label.children(
                        "Under",
                        h.select
                          .value(model.parent === null ? "" : String(model.parent))
                          .attr(
                            "aria-invalid",
                            problem === "A task goes under a plan." ? "true" : undefined,
                          )
                          .on("change", ({ value }) => CaptureMessage.ChangedParent({ value }))
                          .children(
                            h.option
                              .key("none")
                              .attr("value", "")
                              .children(
                                model.type === "note"
                                  ? "Nothing: the inbox"
                                  : model.type === "plan"
                                    ? "Nothing: a plan of its own"
                                    : "Choose a plan",
                              ),
                            !parentKnown &&
                              model.parent !== null &&
                              h.option
                                .key(`p${model.parent}`)
                                .attr("value", String(model.parent))
                                .children(`R${model.parent}`),
                            plans.map((plan) =>
                              h.option
                                .key(`p${plan.id}`)
                                .attr("value", String(plan.id))
                                .children(`R${plan.id} ${plan.title}`),
                            ),
                          ),
                      ),
                      h.label.children(
                        "Subtype",
                        h.input
                          .attr("type", "text")
                          .attr("placeholder", "issue, idea, bug…")
                          .attr("autocomplete", "off")
                          .value(model.subtype)
                          .on("input", ({ value }) => CaptureMessage.UpdatedSubtype({ value })),
                      ),
                    ),
                    problem !== null && h.p.class("cerr").attr("role", "alert").children(problem),
                    model.notice !== null &&
                      h.p.class("cnote").attr("role", "status").children(model.notice),
                    h.div
                      .class("cf")
                      .children(
                        h.span.children(
                          h.kbd("⌘"),
                          " ",
                          h.kbd("↵"),
                          " to save · ",
                          h.kbd("esc"),
                          " to discard",
                        ),
                        h.span
                          .class("cbtns")
                          .children(
                            h.button
                              .attr("type", "button")
                              .class("btn")
                              .on("click", CaptureMessage.ClickedDiscard())
                              .children("Discard"),
                            h.button.attr("type", "submit").class("btn", "pri").children("Save"),
                          ),
                      ),
                  ),
              ),
            ),
          ),
        ),
    });
  },
});

export const Capture = CaptureNoDeps.pipe(Component.provide([ThingList.layer, SendWrite.layer]));
