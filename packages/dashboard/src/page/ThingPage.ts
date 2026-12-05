import "./page.css";
import type { View } from "@effect/ui";
import { Command, Component, UiSchema } from "@effect/ui";
import { Menu } from "@effect/ui-kit";
import { Html, HtmlCommand } from "@effect/ui/html";
import { Effect, Option, Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Chevron, LineIcon, StatusGlyph, icons } from "#components/Glyph";
import {
  ActorName,
  Avatar,
  InsideCue,
  RelativeTime,
  StateBadge,
  StateLabel,
  ThingId,
} from "#components/Thing";
import { actorLongName, actorName, actorTitle } from "#domain/Actor";
import type { Thing } from "#domain/Api";
import type { Comment, Goal } from "@rotta/core/dashboard/schema";
import { heldFor, timeAgo } from "#domain/Time";
import {
  goalsText,
  indexThings,
  insideCounts,
  isClosed,
  progressOf,
  progressText,
  reasonsOf,
  reasonText,
  stateLabel,
  stateTone,
  thingState,
  type ListThing,
  type Reason,
  type ThingIndex,
} from "#domain/Thing";
import {
  cancelMessage,
  closePlanMessage,
  doneToast,
  infoToast,
  refusedToast,
  undoOf,
  WriteDone,
  WriteRefused,
  WriteRequest,
} from "#domain/Write";
import { SendWrite } from "#queries/SendWrite";
import { ThingDetail } from "#queries/ThingDetail";
import { ThingList } from "#queries/ThingList";
import { Overlay, Shell, ShellAction, type ShellValue } from "#shell/Shell";
import { keySubscription } from "#shell/keys";
import { projectHref } from "../routes.ts";
import { planRoots, subtreeActivity } from "../list/views.ts";
import { actionBarFor, barTone, confirmText, reviewText, type ActionBar } from "./actionBar.ts";
import { PageKeys } from "./keys.ts";
import { MarkdownText } from "./markdown.ts";
import {
  childCountText,
  expandable,
  filterOutline,
  highlight,
  linkGroups,
  outlineLevel,
  parseQuery,
  workStates,
  type OutlineQuery,
} from "./outline.ts";

// The thing page: the right column on a laptop; on a phone it covers the
// list (the shell's layout does that while a thing is open). One column, in
// this order: crumbs with the id and Copy link, the title, the state line,
// the summary, the action bar, Goals, Work, Links, the body and Comments.
//
// `ThingPage` is what App mounts. It draws the empty pane, or a
// `ThingArticle` keyed by the thing's id, so what the person opened, typed
// or folded on one thing starts over on the next.
//
// The open thing comes from the detail read (`ThingDetail`, as MCP `show`
// sends it): its body, goals with their stamps, comments and ancestors.
// What is under it and its links come from the slim list (`ThingList`).
//
// Buttons that write (close, approve, release, make a task, cancel, reopen,
// comment) send the write themselves (#queries/SendWrite), naming the status
// the page shows as `from`, and report what happened, or the server's
// reason, to the shell's toast, with an Undo for a close or cancel. Copying
// reports there too.

export const ThingPageProps = Schema.Struct({
  project: Schema.String,
  thingId: Schema.NullOr(Schema.Number),
  overlay: Overlay,
});
export type ThingPageProps = typeof ThingPageProps.Type;

// ---------------------------------------------------------------------------
// The article
// ---------------------------------------------------------------------------

export const ThingArticleProps = Schema.Struct({
  project: Schema.String,
  thingId: Schema.Number,
  overlay: Overlay,
});
export type ThingArticleProps = typeof ThingArticleProps.Type;

const Ids = Schema.Array(Schema.Number);

export const ThingArticleModel = Schema.Struct({
  /** Close plan… was pressed, and the person hasn't answered. */
  confirming: Schema.Boolean,
  /** The goal whose menu is open. */
  goalMenu: Schema.NullOr(Schema.Number),
  /** Goals whose long result is shown in full. */
  results: Ids,
  /** Goals whose check is shown or folded against its default. */
  checks: Ids,
  /** The body is clipped to its first lines. */
  bodyClipped: Schema.Boolean,
  /** Outline rows expanded in place. */
  expanded: Ids,
  /** Outline levels whose closed things are shown. */
  closedShown: Ids,
  /** Every level's closed things are shown. */
  allClosed: Schema.Boolean,
  /** The outline's filter. */
  query: Schema.String,
  /** The comment being written. */
  draft: Schema.String,
  /** A write from the page is under way; its buttons wait for it. */
  writing: Schema.Boolean,
});
export type ThingArticleModel = typeof ThingArticleModel.Type;

const GoalId = { goal: Schema.Number };

export const ThingArticleMessage = UiSchema.TaggedEnum({
  ClickedBack: {},
  ClickedThing: { id: Schema.Number },
  ClickedCopyId: {},
  ClickedCopyLink: {},
  ClickedCopyCommand: { command: Schema.String },
  SucceededCopyText: { what: Schema.String },
  FailedCopyText: { what: Schema.String },
  SucceededSendWrite: { request: WriteRequest, done: WriteDone },
  FailedSendWrite: { request: WriteRequest, refused: WriteRefused },
  ClickedOpenGraph: {},
  ClickedClosePlan: {},
  PressedCloseKey: {},
  ClickedKeepOpen: {},
  ClickedConfirmClose: {},
  ClickedApproveGoals: {},
  ClickedReleaseClaim: {},
  ClickedReopen: {},
  ClickedMoveUnderPlan: {},
  ClickedMakeTask: {},
  ClickedCancelNote: {},
  RequestedOpenGoalMenu: GoalId,
  RequestedCloseGoalMenu: {},
  PickedGoalMenuItem: { goal: Schema.Number, value: Schema.String },
  ToggledResult: GoalId,
  ToggledCheck: GoalId,
  ClickedToggleBody: {},
  ToggledOutlineRow: { id: Schema.Number },
  ToggledClosedAt: { id: Schema.Number },
  ClickedExpandAll: {},
  ClickedCollapseAll: {},
  ClickedShowClosed: {},
  UpdatedOutlineQuery: { query: Schema.String },
  PressedEscapeInFilter: {},
  UpdatedDraft: { draft: Schema.String },
  RequestedSendComment: {},
  PressedReplyKey: {},
});
export type ThingArticleMessage = typeof ThingArticleMessage.Type;
const Msg = ThingArticleMessage;

/** The comment box, which R focuses. */
export const CommentBox = Html.ref("CommentBox", "textarea");

/** Copies text to the clipboard, and says whether it could. */
export const CopyText = Command.make(
  "CopyText",
  { args: { text: Schema.String, what: Schema.String } },
  ({ text, what }) =>
    Effect.tryPromise(() => navigator.clipboard.writeText(text)).pipe(
      Effect.match({
        onSuccess: () => Msg.SucceededCopyText({ what }),
        onFailure: () => Msg.FailedCopyText({ what }),
      }),
    ),
);

/** Copies a path of this app as a whole URL, against the page's own address. */
export const CopyLink = Command.make(
  "CopyLink",
  { args: { path: Schema.String, what: Schema.String } },
  ({ path, what }) =>
    Effect.tryPromise(() =>
      navigator.clipboard.writeText(new URL(path, window.location.href).href),
    ).pipe(
      Effect.match({
        onSuccess: () => Msg.SucceededCopyText({ what }),
        onFailure: () => Msg.FailedCopyText({ what }),
      }),
    ),
);

const toggle = (ids: ReadonlyArray<number>, id: number): ReadonlyArray<number> =>
  ids.includes(id) ? ids.filter((each) => each !== id) : [...ids, id];

/** The open thing in the list's shape, from the detail read, for the state, reasons and bar. */
export const asListThing = (thing: Thing): ListThing => ({
  id: thing.id,
  title: thing.title,
  type: thing.type,
  status: thing.status,
  frontier: thing.frontier ?? (thing.status === "open" ? "blocked" : thing.status),
  updated_at: thing.updated_at,
  ...(thing.subtype === undefined ? {} : { subtype: thing.subtype }),
  ...(thing.tags === undefined ? {} : { tags: thing.tags }),
  ...(thing.frontier_reasons === undefined ? {} : { frontier_reasons: thing.frontier_reasons }),
  ...(thing.claim === undefined ? {} : { claim: thing.claim }),
  ...(thing.stale === undefined ? {} : { stale: thing.stale }),
  ...(thing.parent_ids === undefined ? {} : { parent_ids: thing.parent_ids }),
  ...(thing.updated_by === undefined ? {} : { updated_by: thing.updated_by }),
});

/** A goal's state as its label says it: a recorded unmet check wins over the state. */
const goalLabel = (goal: Goal): { readonly cls: string; readonly text: string } => {
  if (goal.verdict === "unmet") return { cls: "unmet", text: "Unmet" };
  switch (goal.state) {
    case "achieved":
      return { cls: "achieved", text: "Achieved" };
    case "approved":
      return { cls: "approved", text: "Approved" };
    default:
      return { cls: "declared", text: "Not approved" };
  }
};

/** A goal's recorded result: an achieved or unmet goal's description. */
const resultOf = (goal: Goal): string | undefined =>
  (goal.verdict === "achieved" || goal.verdict === "unmet") && goal.description !== undefined
    ? goal.description
    : undefined;

/** Past this many characters a result is clamped, with a control to read the rest. */
export const resultClampAt = 420;

/** Past this many characters the body gets a control to clip it. */
const bodyClipAt = 600;

const capitalize = (text: string) => `${text.charAt(0).toUpperCase()}${text.slice(1)}`;

const isReviewablePlan = (detail: AsyncResult.AsyncResult<Thing, unknown>): boolean =>
  AsyncResult.isSuccess(detail) &&
  detail.value.type === "plan" &&
  thingState(asListThing(detail.value)) === "reviewable";

const ArticleDef = Html.component({
  name: "ThingArticle",
  props: ThingArticleProps,
  model: ThingArticleModel,
  message: ThingArticleMessage,
  reads: { shell: Shell },
  queries: {
    detail: {
      query: ThingDetail,
      args: ({ props }) => ({ project: props.project, ref: String(props.thingId) }),
    },
    things: { query: ThingList, args: ({ props }) => ({ project: props.project }), restore: false },
  },
  restore: (model) => ({ ...model, writing: false, goalMenu: null }),
});

type H = Html.H<ThingArticleMessage>;

/** The `$` every handler gets, for the helpers that several share. */
const anyUpdate = ArticleDef.update(($) => $.model);
type Update = Parameters<typeof anyUpdate>[0];

/** The open thing as the page last read it, once it has. */
const shownThing = ($: Pick<Update, "queries">): Thing | undefined =>
  AsyncResult.isSuccess($.queries.detail) ? $.queries.detail.value : undefined;

/** Sends a write the page asked for, made from the thing as the page shows it. */
const write = ($: Update, make: (thing: Thing) => WriteRequest | undefined) => {
  const thing = shownThing($);
  if (thing === undefined || $.model.writing) return $.model;
  const request = make(thing);
  if (request === undefined) return $.model;
  return $.evolve({ writing: true, confirming: false, goalMenu: null }).run(
    SendWrite.make({ project: $.props.project, request }).pipe(
      Command.match({
        onSuccess: (done) => Msg.SucceededSendWrite({ request, done }),
        onFailure: (refused) => Msg.FailedSendWrite({ request, refused }),
      }),
    ),
  );
};

const seen = (thing: Thing) => [{ id: thing.id, from: thing.status }];

export const ThingArticle = ArticleDef.make({
  init: () => ({
    confirming: false,
    goalMenu: null,
    results: [],
    checks: [],
    bodyClipped: false,
    expanded: [],
    closedShown: [],
    allClosed: false,
    query: "",
    draft: "",
    writing: false,
  }),
  update: {
    ClickedBack: ($) => $.send(Shell, ShellAction.RequestedCloseThing()),
    ClickedThing: ($, { id }) => $.send(Shell, ShellAction.RequestedOpenThing({ id })),
    ClickedCopyId: ($) =>
      $.run(CopyText.make({ text: `T${$.props.thingId}`, what: `T${$.props.thingId}` })),
    ClickedCopyLink: ($) =>
      $.run(
        CopyLink.make({
          path: projectHref($.props.project, $.reads.shell.view, $.props.thingId),
          what: "the link",
        }),
      ),
    ClickedCopyCommand: ($, { command }) => $.run(CopyText.make({ text: command, what: command })),
    SucceededCopyText: ($, { what }) =>
      $.send(Shell, ShellAction.RequestedToast({ toast: infoToast(`Copied ${what}`) })),
    FailedCopyText: ($, { what }) =>
      $.send(Shell, ShellAction.RequestedToast({ toast: infoToast(`Couldn't copy ${what}`) })),
    ClickedOpenGraph: ($) => $.send(Shell, ShellAction.RequestedOpenGraph({ id: $.props.thingId })),
    ClickedClosePlan: ($) => $.evolve({ confirming: true }),
    PressedCloseKey: ($) =>
      isReviewablePlan($.queries.detail) ? $.evolve({ confirming: true }) : $.model,
    ClickedKeepOpen: ($) => $.evolve({ confirming: false }),
    ClickedConfirmClose: ($) =>
      write($, (thing) =>
        WriteRequest.cases.Close.make({
          things: seen(thing),
          status: "done",
          message: closePlanMessage,
        }),
      ),
    ClickedApproveGoals: ($) =>
      write($, (thing) =>
        WriteRequest.cases.Approve.make({ id: thing.id, from: thing.status, goals: null }),
      ),
    ClickedReleaseClaim: ($) =>
      write($, (thing) => WriteRequest.cases.Release.make({ id: thing.id })),
    ClickedReopen: ($) =>
      write($, (thing) => WriteRequest.cases.Reopen.make({ things: seen(thing) })),
    ClickedMoveUnderPlan: ($) => {
      const thing = shownThing($);
      if (thing === undefined) return $.model;
      return $.send(
        Shell,
        ShellAction.RequestedOpenMovePicker({ things: seen(thing), makeTask: false }),
      );
    },
    ClickedMakeTask: ($) => {
      const thing = shownThing($);
      if (thing === undefined) return $.model;
      // A task needs a parent: a note in the inbox gets one in the picker.
      if ((thing.parent_ids ?? []).length === 0)
        return $.send(
          Shell,
          ShellAction.RequestedOpenMovePicker({ things: seen(thing), makeTask: true }),
        );
      return write($, () =>
        WriteRequest.cases.MakeTask.make({ things: seen(thing), parent: null }),
      );
    },
    ClickedCancelNote: ($) =>
      write($, (thing) =>
        WriteRequest.cases.Close.make({
          things: seen(thing),
          status: "canceled",
          message: cancelMessage,
        }),
      ),
    SucceededSendWrite: ($, { request, done }) =>
      $.evolve({
        writing: false,
        draft: (draft) => (request._tag === "Comment" ? "" : draft),
      }).send(
        Shell,
        ShellAction.RequestedToast({ toast: doneToast(request, done, undoOf(request, done)) }),
      ),
    FailedSendWrite: ($, { request, refused }) =>
      $.evolve({ writing: false }).send(
        Shell,
        ShellAction.RequestedToast({ toast: refusedToast(request, refused) }),
      ),
    RequestedOpenGoalMenu: ($, { goal }) => $.evolve({ goalMenu: goal }),
    RequestedCloseGoalMenu: ($) => $.evolve({ goalMenu: null }),
    PickedGoalMenuItem: ($, { goal, value }) => {
      if (value !== "approve") return $.evolve({ goalMenu: null });
      return write($, (thing) =>
        WriteRequest.cases.Approve.make({ id: thing.id, from: thing.status, goals: [goal] }),
      );
    },
    ToggledResult: ($, { goal }) => $.evolve({ results: (ids) => toggle(ids, goal) }),
    ToggledCheck: ($, { goal }) => $.evolve({ checks: (ids) => toggle(ids, goal) }),
    ClickedToggleBody: ($) => $.evolve({ bodyClipped: (clipped) => !clipped }),
    ToggledOutlineRow: ($, { id }) => $.evolve({ expanded: (ids) => toggle(ids, id) }),
    ToggledClosedAt: ($, { id }) => $.evolve({ closedShown: (ids) => toggle(ids, id) }),
    ClickedExpandAll: ($) => {
      const list = AsyncResult.value($.queries.things);
      return list._tag === "Some"
        ? $.evolve({ expanded: expandable(indexThings(list.value.things), $.props.thingId) })
        : $.model;
    },
    ClickedCollapseAll: ($) => $.evolve({ expanded: [], closedShown: [] }),
    ClickedShowClosed: ($) => $.evolve({ allClosed: (all) => !all }),
    UpdatedOutlineQuery: ($, { query }) => $.evolve({ query }),
    PressedEscapeInFilter: ($) => $.evolve({ query: "" }),
    UpdatedDraft: ($, { draft }) => $.evolve({ draft }),
    RequestedSendComment: ($) => {
      const body = $.model.draft;
      if (body.trim() === "") return $.model;
      return write($, (thing) => WriteRequest.cases.Comment.make({ id: thing.id, body }));
    },
    PressedReplyKey: ($) => $.run(HtmlCommand.Focus.make({ ref: CommentBox }).pipe(Command.asNoop)),
  },
  subscriptions: ({ props, queries }) => [
    keySubscription(PageKeys, props.overlay, (id) => {
      if (id === "reply") return Msg.PressedReplyKey();
      if (id === "close")
        return isReviewablePlan(queries.detail) ? Msg.PressedCloseKey() : undefined;
      return undefined;
    }),
  ],
  view: (h, model) =>
    h.article.class("dw").children(
      AsyncResult.match(h.queries.detail, {
        onInitial: () => [
          Crumbs(h, h.props.thingId, undefined),
          h.p.class("none").children("Loading…"),
        ],
        onFailure: () => [
          Crumbs(h, h.props.thingId, undefined),
          h.p
            .class("none")
            .attr("role", "alert")
            .children(`T${h.props.thingId} couldn't be loaded.`),
        ],
        onSuccess: ({ value: thing }) => {
          const list = AsyncResult.value(h.queries.things);
          const index = list._tag === "Some" ? indexThings(list.value.things) : undefined;
          return Page(h, contextOf(h.props.project, h.reads.shell, index), model, thing, index);
        },
      }),
    ),
});

// ---------------------------------------------------------------------------
// The page's parts
// ---------------------------------------------------------------------------

interface Context {
  readonly href: (id: number) => string;
  readonly exists: (id: number) => boolean;
  readonly now: number;
}

const contextOf = (project: string, shell: ShellValue, index: ThingIndex | undefined): Context => ({
  href: (id) => projectHref(project, shell.view, id),
  exists: (id) => index?.byId.has(id) ?? false,
  now: shell.now,
});

/** A link to a thing that opens it in the page, leaving a click with a modifier key to the browser. */
const ThingLink = (h: H, ctx: Context, id: number) =>
  h.a
    .attr("href", ctx.href(id))
    .on(
      "click",
      ({ button, meta, ctrl, shift, alt }) =>
        button !== 0 || meta || ctrl || shift || alt ? undefined : Msg.ClickedThing({ id }),
      { preventDefault: true },
    );

const Ref = (h: H, ctx: Context, id: number, text = `T${id}`) =>
  ThingLink(h, ctx, id).class("ref").children(text);

const Text = (h: H, ctx: Context, source: string) =>
  MarkdownText(h, source, { exists: ctx.exists, ref: (id, text) => Ref(h, ctx, id, text) });

/** Reasons as one sentence, each reference a link: "2 goals are not approved; T804 under it is open." */
const Reasons = (h: H, ctx: Context, reasons: ReadonlyArray<Reason>) => {
  const out: Array<View.Input<ThingArticleMessage>> = [];
  reasons.forEach((reason, i) => {
    if (i > 0) out.push("; ");
    reason.parts.forEach((part, j) => {
      if (typeof part !== "string") out.push(Ref(h, ctx, part.ref));
      else out.push(i === 0 && j === 0 ? capitalize(part) : part);
    });
  });
  if (reasons.length > 0) out.push(".");
  return out;
};

const Crumbs = (h: H, id: number, thing: Thing | undefined, ctx?: Context) => {
  const ancestors =
    thing === undefined
      ? []
      : (thing.ancestor_ids ?? [])
          .flatMap((ancestorId) => thing.ancestors?.filter((a) => a.id === ancestorId) ?? [])
          .reverse();
  return h.nav
    .class("crumbs")
    .attr("aria-label", "Where it is")
    .children(
      h.button.class("back").on("click", Msg.ClickedBack()).children("‹ Back"),
      ...ancestors.flatMap((ancestor) => [
        ctx === undefined
          ? h.span.key(`a${ancestor.id}`).children(ancestor.title)
          : ThingLink(h, ctx, ancestor.id)
              .key(`a${ancestor.id}`)
              .class("crumb")
              .attr("title", ancestor.title)
              .children(ancestor.title),
        h.span.key(`s${ancestor.id}`).attr("aria-hidden", "true").children("/"),
      ]),
      h.button
        .class("idc")
        .attr("title", "Copy the id")
        .on("click", Msg.ClickedCopyId())
        .children(`T${id}`),
      thing === undefined
        ? null
        : h.span.children(
            thing.subtype === undefined ? thing.type : `${thing.type} · ${thing.subtype}`,
          ),
      h.span.class("sp"),
      h.button.class("tlink").on("click", Msg.ClickedCopyLink()).children("Copy link"),
    );
};

const Page = (
  h: H,
  ctx: Context,
  model: ThingArticleModel,
  thing: Thing,
  index: ThingIndex | undefined,
) => {
  const listed = index?.byId.get(thing.id);
  const self = asListThing(thing);
  const state = thingState(self);
  const goals = [...(thing.goals ?? [])].sort((a, b) => a.position - b.position);
  const bar = actionBarFor(self, goals, index, model.confirming);
  const hasWork = index !== undefined && index.descendants(thing.id).length > 0;
  return [
    Crumbs(h, thing.id, thing, ctx),
    h.h1.class("title").children(thing.title),
    h.div
      .class("stl")
      .children(
        StateBadge(h, state),
        ...(index !== undefined && listed !== undefined ? InsideCue(h, index, listed) : []),
        h.span.children(
          `Created ${timeAgo(thing.created_at, ctx.now)} · changed ${timeAgo(thing.updated_at, ctx.now)} by`,
        ),
        ActorName(h, thing.updated_by, true),
        ...(thing.tags ?? []).map((tag) => h.span.key(tag).class("tag").children(tag)),
      ),
    thing.summary ? h.p.class("lead").children(thing.summary) : null,
    Bar(h, ctx, thing, bar),
    Goals(h, ctx, model, thing, goals),
    index === undefined
      ? h.p.class("muted").children("Loading what is under it…")
      : Work(h, ctx, model, thing.id, index),
    index === undefined || listed === undefined ? null : Links(h, ctx, index, listed, !hasWork),
    Body(h, ctx, model, thing),
    Comments(h, ctx, model, thing.comments ?? []),
  ];
};

// ---------------------------------------------------------------------------
// The action bar
// ---------------------------------------------------------------------------

type Inputs = ReadonlyArray<View.Input<ThingArticleMessage>>;

const CommandToCopy = (h: H, command: string) =>
  h.span
    .class("code")
    .children(
      command,
      h.button
        .class("ib")
        .attr("aria-label", `Copy ${command}`)
        .on("click", Msg.ClickedCopyCommand({ command }))
        .children("Copy"),
    );

const Button = (h: H, label: string, message: ThingArticleMessage, primary = false) =>
  h.button
    .class("btn", primary && "pri")
    .on("click", message)
    .children(label);

const Bar = (h: H, ctx: Context, thing: Thing, bar: ActionBar) => {
  const frame = (title: Inputs, text: Inputs, actions: Inputs) =>
    h.section
      .class("bar", barTone(bar))
      .attr("aria-label", "What to do")
      .children(
        h.div.children(h.h2.children(...title), h.p.children(...text)),
        actions.length === 0 ? null : h.div.class("btns").children(...actions),
      );
  switch (bar._tag) {
    case "Closed":
      return frame(
        [stateLabel[bar.status]],
        [`Last changed ${timeAgo(bar.changedAt, ctx.now)}.`],
        [Button(h, "Reopen", Msg.ClickedReopen())],
      );
    case "ConfirmClose":
      return frame(
        [`Close T${thing.id} as done?`],
        [confirmText(bar.openNotes)],
        [
          Button(h, "Keep open", Msg.ClickedKeepOpen()),
          Button(h, "Close plan", Msg.ClickedConfirmClose(), true),
        ],
      ).on("keydown", ({ key }) => (key === "Escape" ? Msg.ClickedKeepOpen() : undefined));
    case "Claimed": {
      const by = bar.claim.claimed_by;
      const detail = [by?.model, by?.host].filter((part) => part !== undefined).join(" on ");
      return frame(
        [StatusGlyph(h, "claimed"), ` Claimed by ${actorName(by)}`],
        [
          h.span.attr("title", actorTitle(by)).children(detail === "" ? "Held" : detail),
          `, ${heldFor(bar.claim.claimed_at, ctx.now)}. A claim lapses 30 minutes after its last call.`,
        ],
        [Button(h, "Release claim", Msg.ClickedReleaseClaim())],
      );
    }
    case "Review":
      return frame(
        ["Needs review"],
        [reviewText(bar)],
        [Button(h, "Close plan…", Msg.ClickedClosePlan(), true)],
      );
    case "Approve":
      return frame(
        [`${bar.count} ${bar.count === 1 ? "goal" : "goals"} to approve`],
        [
          ...Reasons(h, ctx, bar.reasons),
          " Nothing under this plan can start until its goals are approved.",
        ],
        [
          Button(
            h,
            bar.count === 1 ? "Approve it" : "Approve all",
            Msg.ClickedApproveGoals(),
            true,
          ),
        ],
      );
    case "NoGoals":
      return frame(
        ["No goals yet"],
        [
          ...Reasons(h, ctx, bar.reasons),
          " Nothing under a plan can start until it has approved goals. Plan it with an agent:",
        ],
        [CommandToCopy(h, `/rotta:plan T${thing.id}`)],
      );
    case "Ready":
      return bar.built
        ? frame(
            ["Built, goals not checked"],
            [
              `Everything under it is closed. ${
                bar.goals === 0
                  ? "Its goals still need their checks run"
                  : bar.goals === 1
                    ? "1 goal still needs its check run"
                    : `${bar.goals} goals still need their checks run`
              }. Hand it to an agent:`,
            ],
            [CommandToCopy(h, `/rotta:execute T${thing.id}`)],
          )
        : frame(
            ["Ready"],
            ["Nothing blocks it. Hand it to an agent:"],
            [CommandToCopy(h, `/rotta:execute T${thing.id}`)],
          );
    case "Note":
      return frame(
        bar.parent === undefined ? ["In the inbox"] : ["Note under ", Ref(h, ctx, bar.parent)],
        [
          `Last changed ${timeAgo(bar.changedAt, ctx.now)}${bar.stale ? ", untouched for more than two weeks" : ""}.`,
        ],
        [
          Button(h, "Move under a plan…", Msg.ClickedMoveUnderPlan()),
          Button(h, "Make it a task", Msg.ClickedMakeTask()),
          Button(h, "Cancel", Msg.ClickedCancelNote()),
        ],
      );
    case "Blocked":
      return frame(
        ["Blocked"],
        bar.reasons.length > 0
          ? Reasons(h, ctx, bar.reasons)
          : bar.openChildren > 0
            ? [
                `${bar.openChildren} ${bar.openChildren === 1 ? "thing under it is" : "things under it are"} open.`,
              ]
            : ["The server gave no reason."],
        [],
      );
  }
};

// ---------------------------------------------------------------------------
// Goals
// ---------------------------------------------------------------------------

const Goals = (
  h: H,
  ctx: Context,
  model: ThingArticleModel,
  thing: Thing,
  goals: ReadonlyArray<Goal>,
) => {
  if (goals.length === 0) {
    if (thing.type !== "plan") return null;
    return h.section
      .class("sec")
      .attr("aria-label", "Goals")
      .children(
        h.h2.class("sh").children("Goals", h.span("none yet")),
        h.p.class("muted").children("Goals say what done means and how it gets checked."),
      );
  }
  const achieved = goals.filter((goal) => goal.state === "achieved").length;
  return h.section
    .class("sec")
    .attr("aria-label", "Goals")
    .children(
      h.h2.class("sh").children("Goals", h.span(`${achieved} of ${goals.length} achieved`)),
      ...goals.map((goal, i) => GoalRow(h, ctx, model, goal, i + 1)),
    );
};

const GoalRow = (h: H, ctx: Context, model: ThingArticleModel, goal: Goal, number: number) => {
  const label = goalLabel(goal);
  const result = resultOf(goal);
  const checkOpen = (result === undefined) !== model.checks.includes(goal.id);
  const long = result !== undefined && result.length >= resultClampAt;
  const full = model.results.includes(goal.id);
  const recorded = (label: string, by: string) =>
    h.span.children(
      h.b(label),
      ` ${by} `,
      ActorName(h, goal.stamp_actor, true),
      ...(goal.stamped_at === undefined ? [] : [" · ", RelativeTime(h, goal.stamped_at, ctx.now)]),
    );
  const note =
    result !== undefined
      ? h.div.class("evi").children(
          h.div.class("evh").children(recorded("Result", "recorded by")),
          Text(h, ctx, result).class("evt", long && !full && "clamp"),
          long
            ? h.button
                .class("more")
                .attr("aria-expanded", `${full}`)
                .on("click", Msg.ToggledResult({ goal: goal.id }))
                .children(full ? "Show less" : "Read the whole result")
            : null,
        )
      : goal.verdict === "approved" || goal.verdict === "rejected"
        ? h.div
            .class("evn")
            .children(
              recorded(goal.verdict === "approved" ? "Approved" : "Rejected", "by"),
              goal.description ? `: ${goal.description}` : null,
            )
        : null;
  return h.div
    .key(String(goal.id))
    .class("goal")
    .children(
      h.span.class("gs", label.cls).children(label.text),
      h.div.class("o").children(Text(h, ctx, goal.outcome)),
      goal.state === "declared" ? GoalMenu(h, model, goal, number) : h.span,
      h.div.class("gx").children(
        h.div.class("chk").children(
          h.button
            .class("ckt")
            .attr("aria-expanded", `${checkOpen}`)
            .on("click", Msg.ToggledCheck({ goal: goal.id }))
            .children(Chevron(h, checkOpen), " The check"),
          checkOpen ? Text(h, ctx, goal.verification).class("ckb") : null,
        ),
        note,
      ),
    );
};

const GoalMenu = (h: H, model: ThingArticleModel, goal: Goal, number: number) =>
  Menu(h, {
    key: String(goal.id),
    props: { open: model.goalMenu === goal.id, items: [{ value: "approve", label: "Approve" }] },
    onEmit: {
      RequestedOpen: () => Msg.RequestedOpenGoalMenu({ goal: goal.id }),
      RequestedClose: () => Msg.RequestedCloseGoalMenu(),
      Picked: ({ value }) => Msg.PickedGoalMenuItem({ goal: goal.id, value }),
      Highlighted: () => undefined,
      RequestedQuery: () => undefined,
      Settled: () => undefined,
    },
    view: (goalMenu) =>
      h.div
        .class("menu")
        .children(
          goalMenu
            .trigger({ element: h.button })
            .attr("aria-label", `Goal ${number} actions`)
            .children("⋯"),
          goalMenu
            .positioner(h.div.class("gpos"))
            .children(
              goalMenu
                .popup(h.div.class("gpop"))
                .children(
                  h.span.class("ph").children(`Goal ${number}`),
                  goalMenu.item({ element: h.div, value: "approve" }).children("Approve"),
                ),
            ),
        ),
  });

// ---------------------------------------------------------------------------
// Work
// ---------------------------------------------------------------------------

const graphIcon = "M2.5 3.5h4v3h-4zM9.5 9.5h4v3h-4zM9.5 3.5h4v3h-4zM6.5 5h3M11.5 6.5v3";

const GraphButton = (h: H) =>
  h.button
    .class("btn")
    .on("click", Msg.ClickedOpenGraph())
    .children(LineIcon(h, graphIcon, 14), "Open in graph");

const segmentColor: Readonly<Record<string, string>> = {
  done: "var(--ink2)",
  reviewable: "var(--you)",
  claimed: "var(--agent)",
  ready: "var(--ready)",
  blocked: "var(--line2)",
};

const Work = (h: H, ctx: Context, model: ThingArticleModel, id: number, index: ThingIndex) => {
  const all = index.descendants(id);
  if (all.length === 0) return null;
  const progress = progressOf(index, id);
  const summary = [
    progress.total > 0 ? `${progress.done} of ${progress.total} done` : "",
    progress.openNotes > 0
      ? `${progress.openNotes} open ${progress.openNotes === 1 ? "note" : "notes"}`
      : "",
    all.length > index.children(id).length ? `${all.length} things in all` : "",
  ]
    .filter((part) => part !== "")
    .join(" · ");
  const segments = workStates(index, id);
  const query = parseQuery(model.query);
  return h.section
    .class("sec")
    .attr("aria-label", "Work")
    .children(
      h.div
        .class("wkh")
        .children(h.h2("Work", h.span(summary)), h.span.class("sp"), GraphButton(h)),
      segments.length === 0
        ? null
        : h.div
            .class("prog")
            .attr("aria-hidden", "true")
            .children(
              ...segments.map(({ state, count }) =>
                h.i
                  .key(state)
                  .attr("title", `${count} ${stateLabel[state].toLowerCase()}`)
                  .style({ flex: String(count), background: segmentColor[state]! }),
              ),
            ),
      h.div.class("oltools").children(
        h.label.class("filt").children(
          LineIcon(h, icons.search, 14),
          h.input
            .attr("type", "search")
            .attr("aria-label", "Find under this")
            .attr("placeholder", `Find among the ${all.length} things under this`)
            .attr("autocomplete", "off")
            .value(model.query)
            .on("input", ({ value }) => Msg.UpdatedOutlineQuery({ query: value }))
            .on(
              "keydown",
              ({ key }) => (key === "Escape" ? Msg.PressedEscapeInFilter() : undefined),
              { preventDefault: true },
            ),
        ),
        h.button.class("tlink").on("click", Msg.ClickedExpandAll()).children("Expand all"),
        h.button.class("tlink").on("click", Msg.ClickedCollapseAll()).children("Collapse"),
        h.button
          .class("tlink", model.allClosed && "on")
          .attr("aria-pressed", `${model.allClosed}`)
          .on("click", Msg.ClickedShowClosed())
          .children(model.allClosed ? "Hide closed" : "Show closed"),
      ),
      h.div
        .class("olbody")
        .children(
          ...(query === undefined
            ? OutlineLevelView(h, ctx, model, index, id, [id])
            : Matches(h, ctx, index, id, query, model.query)),
        ),
    );
};

const OutlineLevelView = (
  h: H,
  ctx: Context,
  model: ThingArticleModel,
  index: ThingIndex,
  id: number,
  path: ReadonlyArray<number>,
): Inputs => {
  const level = outlineLevel(index, id);
  const showClosed = model.allClosed || model.closedShown.includes(id);
  const row = (thing: ListThing) => OutlineRow(h, ctx, model, index, thing, path);
  return [
    ...level.work.flatMap(row),
    ...(level.notes.length > 0 && level.work.length > 0
      ? [
          h.div
            .key(`notes-${path.join(".")}`)
            .class("olsub")
            .children("Notes"),
        ]
      : []),
    ...level.notes.flatMap(row),
    ...(level.closed.length > 0
      ? [
          h.div
            .key(`closed-${path.join(".")}`)
            .class("olsub")
            .children(
              h.button
                .attr("aria-expanded", `${showClosed}`)
                .on("click", Msg.ToggledClosedAt({ id }))
                .children(Chevron(h, showClosed), ` ${level.closed.length} closed`),
            ),
        ]
      : []),
    ...(showClosed ? level.closed.flatMap(row) : []),
  ];
};

/** The words under an outline row: its first reason when blocked, and its inside cue. */
const RowSub = (h: H, index: ThingIndex, thing: ListThing) => {
  const reasons = thingState(thing) === "blocked" ? reasonsOf(thing, index) : [];
  const cue = InsideCue(h, index, thing);
  const first = reasons[0];
  if (first === undefined && cue.length === 0) return null;
  return h.span
    .class("path")
    .children(
      first === undefined
        ? null
        : `${capitalize(reasonText(first))}${reasons.length > 1 ? `, +${reasons.length - 1} more` : ""} `,
      ...cue,
    );
};

const RowMeta = (h: H, thing: ListThing) => {
  const state = thingState(thing);
  return h.span
    .class("ka")
    .children(
      stateTone[state] !== undefined
        ? StateLabel(h, state)
        : isClosed(thing)
          ? h.span.children(thing.status)
          : state === "blocked"
            ? h.span.class("lbl").children("Blocked")
            : null,
      h.span.class("mono").children(`T${thing.id}`),
    );
};

const OutlineRow = (
  h: H,
  ctx: Context,
  model: ThingArticleModel,
  index: ThingIndex,
  thing: ListThing,
  path: ReadonlyArray<number>,
): Inputs => {
  const canOpen = index.children(thing.id).length > 0 && !path.includes(thing.id);
  const open = canOpen && model.expanded.includes(thing.id);
  const counts = childCountText(index, thing.id);
  const key = `${path.join(".")}.${thing.id}`;
  return [
    h.div
      .key(key)
      .class("ol", isClosed(thing) && "dim", thing.status === "canceled" && "x")
      .children(
        canOpen
          ? h.button
              .class("car")
              .attr("aria-expanded", `${open}`)
              .attr("aria-label", `${open ? "Collapse" : "Expand"} T${thing.id}`)
              .on("click", Msg.ToggledOutlineRow({ id: thing.id }))
              .children(Chevron(h, open))
          : h.span,
        h.span.class("g").children(StatusGlyph(h, thingState(thing))),
        ThingLink(h, ctx, thing.id)
          .class("kt")
          .children(
            thing.title,
            thing.type === "plan" ? h.span.class("ty").children("plan") : null,
            counts === "" ? null : h.span.class("cnt").children(counts),
          ),
        RowMeta(h, thing),
        RowSub(h, index, thing),
      ),
    ...(open
      ? [
          h.div
            .key(`${key}-in`)
            .class("olg")
            .children(...OutlineLevelView(h, ctx, model, index, thing.id, [...path, thing.id])),
        ]
      : []),
  ];
};

const Matches = (
  h: H,
  ctx: Context,
  index: ThingIndex,
  rootId: number,
  query: OutlineQuery,
  text: string,
): Inputs => {
  const matches = filterOutline(index, rootId, query);
  if (matches.length === 0)
    return [
      h.div
        .class("olsub", "flat")
        .attr("role", "status")
        .children(`Nothing under this matches “${text.trim()}”. Titles and ids only.`),
    ];
  return [
    h.div
      .class("olsub", "flat")
      .attr("role", "status")
      .children(`${matches.length} ${matches.length === 1 ? "match" : "matches"}, open first`),
    ...matches.map(({ thing, path }) =>
      h.div
        .key(String(thing.id))
        .class("ol", isClosed(thing) && "dim", thing.status === "canceled" && "x")
        .children(
          h.span,
          h.span.class("g").children(StatusGlyph(h, thingState(thing))),
          ThingLink(h, ctx, thing.id)
            .class("kt")
            .children(
              ...highlight(thing.title, query).map((part) =>
                part.hit ? h.mark(part.text) : part.text,
              ),
              thing.type === "plan" ? h.span.class("ty").children("plan") : null,
            ),
          RowMeta(h, thing),
          path.length === 0
            ? null
            : h.span
                .class("path")
                .children(
                  "in ",
                  ...path.flatMap((step, i) => [
                    i > 0 ? " › " : "",
                    Ref(h, ctx, step.id),
                    ` ${step.title.length > 40 ? `${step.title.slice(0, 40)}…` : step.title}`,
                  ]),
                ),
        ),
    ),
  ];
};

// ---------------------------------------------------------------------------
// Links
// ---------------------------------------------------------------------------

const Links = (h: H, ctx: Context, index: ThingIndex, thing: ListThing, withGraph: boolean) => {
  const groups = linkGroups(index, thing);
  if (groups.length === 0) return null;
  const count = groups.reduce((sum, group) => sum + group.things.length, 0);
  return h.section
    .class("sec")
    .attr("aria-label", "Links")
    .children(
      h.div
        .class("wkh")
        .children(
          h.h2("Links", h.span(String(count))),
          h.span.class("sp"),
          withGraph ? GraphButton(h) : null,
        ),
      ...groups.flatMap((group) => [
        h.h3.key(group.label).class("olsub", "flat").children(group.label),
        ...group.things.map((other) =>
          h.div
            .key(`${group.label}-${other.id}`)
            .class("ol", isClosed(other) && "dim", other.status === "canceled" && "x")
            .children(
              h.span,
              h.span.class("g").children(StatusGlyph(h, thingState(other))),
              ThingLink(h, ctx, other.id)
                .class("kt")
                .children(
                  other.title,
                  other.type === "plan" ? h.span.class("ty").children("plan") : null,
                ),
              RowMeta(h, other),
            ),
        ),
      ]),
    );
};

// ---------------------------------------------------------------------------
// The body and comments
// ---------------------------------------------------------------------------

const Body = (h: H, ctx: Context, model: ThingArticleModel, thing: Thing) => {
  if (thing.body.trim() === "") return null;
  const clippable = thing.body.length > bodyClipAt;
  const clipped = clippable && model.bodyClipped;
  const heading = thing.type === "plan" ? "The plan" : "Details";
  return h.section
    .class("sec")
    .attr("aria-label", heading)
    .children(
      h.h2.class("sh").children(
        heading,
        h.span.class("sp"),
        clippable
          ? h.button
              .attr("aria-expanded", `${!clipped}`)
              .on("click", Msg.ClickedToggleBody())
              .children(clipped ? "Show all" : "Collapse")
          : null,
      ),
      Text(h, ctx, thing.body).class(clipped && "clip"),
    );
};

const statusChange = (comment: Comment): string | undefined =>
  comment.to_status === undefined
    ? undefined
    : comment.from_status === undefined
      ? `marked ${comment.to_status}`
      : `${comment.from_status} → ${comment.to_status}`;

const Comments = (
  h: H,
  ctx: Context,
  model: ThingArticleModel,
  comments: ReadonlyArray<Comment>,
) => {
  const ordered = [...comments].sort((a, b) =>
    a.created_at < b.created_at ? -1 : a.created_at > b.created_at ? 1 : a.id - b.id,
  );
  return h.section
    .class("sec")
    .attr("aria-label", "Comments")
    .children(
      h.h2
        .class("sh")
        .children(
          "Comments",
          h.span(ordered.length === 0 ? "no comments" : String(ordered.length)),
        ),
      ...ordered.map((comment) => {
        const change = statusChange(comment);
        return h.div
          .key(String(comment.id))
          .class("cm")
          .children(
            Avatar(h, comment.created_by),
            h.div.children(
              h.div
                .class("ch")
                .children(
                  h.b
                    .attr("title", actorTitle(comment.created_by))
                    .children(actorLongName(comment.created_by)),
                  " · ",
                  RelativeTime(h, comment.created_at, ctx.now),
                  change === undefined ? null : ` · ${change}`,
                ),
              comment.title ? h.div.class("ctl").children(comment.title) : null,
              Text(h, ctx, comment.body),
            ),
          );
      }),
      h.form
        .class("compose")
        .on("submit", Msg.RequestedSendComment())
        .children(
          h.textarea
            .ref(CommentBox)
            .attr("aria-label", "Comment")
            .attr("placeholder", "Add a comment for whoever picks this up next")
            .value(model.draft)
            .on("input", ({ value }) => Msg.UpdatedDraft({ draft: value }))
            .on(
              "keydown",
              ({ key, meta, ctrl, composing }) =>
                key === "Enter" && (meta || ctrl) && !composing
                  ? Msg.RequestedSendComment()
                  : undefined,
              { preventDefault: true },
            ),
          h.div.children(
            h.span.children("Markdown · ", h.kbd("⌘"), " ", h.kbd("↵"), " to send"),
            h.button.class("btn", "pri").attr("type", "submit").children("Comment"),
          ),
        ),
    );
};

// ---------------------------------------------------------------------------
// The pane
// ---------------------------------------------------------------------------

/** Segmented progress strip for a plan card in the Project Pulse pane. */
const PlanStrip = <M>(h: Html.H<M>, index: ThingIndex, plan: ListThing) => {
  const work = index
    .descendants(plan.id)
    .filter((child) => child.type !== "note" && child.status !== "canceled");
  if (work.length === 0) return null;
  const maxSegments = 24;
  if (work.length > maxSegments) {
    const progress = progressOf(index, plan.id);
    return h.div
      .class("pstrip-bar")
      .attr("aria-hidden", "true")
      .children(h.i.style({ width: `${Math.round((progress.done / progress.total) * 100)}%` }));
  }
  const cls = (thing: ListThing) => {
    const state = thingState(thing);
    switch (state) {
      case "done":
        return "d";
      case "claimed":
        return "cl";
      case "ready":
        return "rd";
      case "reviewable":
        return "rv";
      default:
        return "";
    }
  };
  return h.div
    .class("pstrip")
    .attr("aria-hidden", "true")
    .children(work.map((item) => h.i.key(String(item.id)).class(cls(item))));
};

/** Overview of active root plans shown in the right pane when no thing is selected. */
const ProjectPulse = <M>(h: Html.H<M>, project: string, index: ThingIndex, shell: ShellValue) => {
  const roots = planRoots(index, "active");
  if (roots.length === 0) return null;
  const shown = roots.slice(0, 8);
  return h.div.class("pulse-pane").children(
    h.header
      .class("pulse-hd")
      .children(
        h.h2(`Active plans in ${project}`),
        h.span(
          roots.length > shown.length
            ? `Showing ${shown.length} of ${roots.length} open plans`
            : `${roots.length} open ${roots.length === 1 ? "plan" : "plans"}`,
        ),
      ),
    h.div.class("pulse-grid").children(
      shown.map((plan) => {
        const sub = subtreeActivity(index, plan.id);
        const counts = insideCounts(index, plan.id);
        const state = thingState(plan);
        const progress = progressOf(index, plan.id);
        const done = progressText(progress);
        const goals = goalsText(plan);
        const pill = sub.hasLiveClaim
          ? { cls: "agent", text: `${sub.liveClaims.length} claimed` }
          : state === "reviewable"
            ? { cls: "you", text: "Needs review" }
            : state === "ready"
              ? { cls: "ready", text: "Ready" }
              : counts.reviewable > 0
                ? { cls: "you", text: `${counts.reviewable} to review` }
                : counts.ready > 0
                  ? { cls: "ready", text: `${counts.ready} ready` }
                  : null;
        const actors = [
          ...new Set(
            sub.liveClaims
              .map((item) => actorName(item.claim?.claimed_by))
              .filter((name) => name !== ""),
          ),
        ];
        return h.a
          .key(String(plan.id))
          .class("plancard", sub.hasLiveClaim && "is-live")
          .attr("href", projectHref(project, shell.view, plan.id))
          .children(
            h.div
              .class("plancard-top")
              .children(
                h.span.class("plancard-title").children(ThingId(h, plan.id), " ", plan.title),
                pill !== null && h.span.class("ppill", pill.cls).children(pill.text),
              ),
            PlanStrip(h, index, plan),
            h.div
              .class("plancard-sub")
              .children(
                done !== "" && h.span(done),
                goals !== "" && h.span(goals),
                counts.ready > 0 &&
                  !sub.hasLiveClaim &&
                  pill?.cls !== "ready" &&
                  h.span.class("lbl", "ready").children(`${counts.ready} ready`),
                sub.lastActivityAt !== "" &&
                  h.span(`active ${timeAgo(sub.lastActivityAt, shell.now)}`),
              ),
            sub.liveClaims.length > 0 &&
              h.div.class("plancard-live").children(
                h.span.class("pdot", "agent", "pulse").attr("aria-hidden", "true"),
                h.span.class("plancard-live-t").children(
                  sub.liveClaims.length === 1
                    ? `T${sub.liveClaims[0]!.id} ${sub.liveClaims[0]!.title}`
                    : `${sub.liveClaims
                        .slice(0, 2)
                        .map((item) => `T${item.id}`)
                        .join(
                          " & ",
                        )}${sub.liveClaims.length > 2 ? ` +${sub.liveClaims.length - 2}` : ""} in progress`,
                ),
                actors.length > 0 && h.span.class("plancard-live-a").children(actors.join(", ")),
              ),
          );
      }),
    ),
    h.p
      .class("pulse-foot")
      .children(
        "Pick any item from the list, or press ",
        h.kbd("⌘K"),
        " to jump to any thing by title or id.",
      ),
  );
};

export const ThingPageNoDeps = Html.component({
  name: "ThingPage",
  props: ThingPageProps,
  model: Schema.Null,
  message: Schema.Never,
  reads: { shell: Shell },
  queries: {
    things: {
      query: ThingList,
      args: ({ props }) => (props.thingId === null ? { project: props.project } : undefined),
      restore: false,
    },
  },
}).make({
  init: () => null,
  update: ($) => $.model,
  view: (h) => {
    const things = Option.map(AsyncResult.value(h.queries.things), ({ things }) =>
      indexThings(things),
    );
    const pulse =
      h.props.thingId === null && things._tag === "Some"
        ? ProjectPulse(h, h.props.project, things.value, h.reads.shell)
        : null;
    return h.main
      .class("doc")
      .attr("tabindex", "-1")
      .children(
        h.props.thingId === null
          ? (pulse ??
              h.div
                .class("none")
                .children(
                  h.b("Pick something from the list"),
                  h.br,
                  "or press ",
                  h.kbd("⌘K"),
                  " to jump to any thing by title or id.",
                ))
          : ThingArticle(h, {
              key: String(h.props.thingId),
              props: {
                project: h.props.project,
                thingId: h.props.thingId,
                overlay: h.props.overlay,
              },
            }),
      );
  },
});

export const ThingPage = ThingPageNoDeps.pipe(
  Component.provide([ThingDetail.layer, ThingList.layer, SendWrite.layer]),
);
