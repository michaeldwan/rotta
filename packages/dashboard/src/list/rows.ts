import { Html } from "@effect/ui/html";
import { ActorName, InsideCue, RelativeTime, StateLabel, ThingId } from "#components/Thing";
import { Chevron, StatusGlyph } from "#components/Glyph";
import {
  goalsText,
  isClosed,
  openNotesText,
  progressOf,
  progressText,
  reasonsOf,
  reasonText,
  thingState,
  untouched,
  type ListThing,
  type ThingIndex,
} from "#domain/Thing";
import { heldFor, relativeTime } from "#domain/Time";
import type { ViewName } from "#domain/View";
import { projectHref } from "../routes.ts";
import { activityTime, subtreeActivity } from "./views.ts";

// The list's rows, as view functions `ListPane` calls through `h.lazy`, so a
// row is built again only when one of its arguments changes. Every argument
// is a value the row reads; a row never reads the pane's Model.
//
// A row is a link to the thing (the Router follows it as a push, as a click
// should), with the tree's caret or the Inbox's checkbox beside it, never
// inside it.

/** What a view's rows show beyond the common parts. */
export interface RowLook {
  /** The parent's id and title under the title. */
  readonly parent: boolean;
  /** "plan" or "task" in the meta line. */
  readonly type: boolean;
  /** A checkbox in place of the glyph, for the Inbox's batch bar. */
  readonly pick: boolean;
}

/** The parts of a row that only the Plans tree has. */
export interface TreePlace {
  readonly depth: number;
  /** Open things under it: a caret when there are any. */
  readonly openChildren: number;
  readonly expanded: boolean;
}

/** What a row's controls send: its caret and its checkbox. */
export interface RowMessages<M> {
  readonly toggledCaret: (id: number) => M;
  readonly toggledPick: (id: number, checked: boolean) => M;
}

/** Each row's element, by thing id (`RowRef.at(id)`), to scroll the selected one into view. */
export const RowRef = Html.ref("ListRow", "div");

/** "3/5 done" with its bar, and "2 open notes": a thing's one progress figure. */
const ProgressFigure = <M>(h: Html.H<M>, index: ThingIndex, thing: ListThing) => {
  if (thing.type === "note") return [];
  const progress = progressOf(index, thing.id);
  const done = progressText(progress);
  const notes = openNotesText(progress);
  return [
    done !== "" &&
      h.span
        .key("progress")
        .class("pg")
        .children(
          h.i
            .class("pbar")
            .attr("aria-hidden", "true")
            .children(
              h.i.style({ width: `${Math.round((progress.done / progress.total) * 100)}%` }),
            ),
          done,
        ),
    notes !== "" && h.span.key("notes").children(notes),
  ];
};

/** A row's meta line: id, type, state or subtype, the first reason, the claim, goals, progress and when it changed. */
const Meta = <M>(h: Html.H<M>, index: ThingIndex, thing: ListThing, look: RowLook, now: number) => {
  const state = thingState(thing);
  const note = thing.type === "note";
  const reasons = state === "blocked" ? reasonsOf(thing, index) : [];
  const goals = goalsText(thing);
  const lastAt = activityTime(thing);
  const stale = !isClosed(thing) && untouched({ updated_at: lastAt }, now);
  return h.span.class("m").children(
    ThingId(h, thing.id),
    look.type && !note && h.span.children(thing.type),
    note ? thing.subtype !== undefined && h.span.children(thing.subtype) : StateLabel(h, state),
    reasons.length > 0 &&
      h.span
        .class("why")
        .children(
          reasonText(reasons[0]!),
          reasons.length > 1 ? `, +${reasons.length - 1} more` : "",
        ),
    thing.claim !== undefined &&
      h.span
        .class("held")
        .children(
          ActorName(h, thing.claim.claimed_by),
          h.span.children(heldFor(thing.claim.claimed_at, now)),
        ),
    goals !== "" && h.span.children(goals),
    ...ProgressFigure(h, index, thing),
    thing.claim === undefined &&
      (stale
        ? h.span
            .class("old")
            .attr("title", lastAt)
            .children(`untouched since ${relativeTime(lastAt, now)}`)
        : RelativeTime(h, lastAt, now)),
  );
};

/**
 * One row of a grouped view or the Plans tree: glyph (or checkbox), title,
 * the parent where the view shows it, the meta line, the inside cue, and
 * (for a collapsed plan with live claims underneath) a 1-line active preview.
 */
export const ThingRow = <M>(
  h: Html.H<M>,
  thing: ListThing,
  index: ThingIndex,
  look: RowLook,
  selected: boolean,
  picked: boolean,
  now: number,
  project: string,
  view: ViewName,
  tree: TreePlace | undefined,
  messages: RowMessages<M>,
) => {
  const state = thingState(thing);
  const parentId = thing.parent_ids?.[0];
  const parent = look.parent && parentId !== undefined ? index.byId.get(parentId) : undefined;
  const cue = InsideCue(h, index, thing);
  const collapsedLive =
    tree !== undefined && !tree.expanded && tree.openChildren > 0
      ? subtreeActivity(index, thing.id).liveClaims.filter((child) => child.id !== thing.id)
      : [];
  const leadClaim = collapsedLive[0];
  return h.div
    .key(String(thing.id))
    .ref(RowRef.at(thing.id))
    .class(
      "r",
      tree !== undefined && "tr",
      look.pick && "pick",
      thing.type === "note" && "note",
      isClosed(thing) && "dim",
      selected && "on",
    )
    .style(tree === undefined ? {} : { paddingLeft: `${16 + tree.depth * 20}px` })
    .children(
      tree === undefined
        ? null
        : tree.openChildren > 0
          ? h.button
              .class("car")
              .attr("aria-expanded", tree.expanded ? "true" : "false")
              .attr("aria-label", `${tree.expanded ? "Collapse" : "Expand"} T${thing.id}`)
              .attr("title", `${tree.openChildren} open under it`)
              .on("click", messages.toggledCaret(thing.id))
              .children(Chevron(h, tree.expanded))
          : h.span.class("car").attr("aria-hidden", "true"),
      look.pick &&
        h.input
          .class("pk")
          .attr("type", "checkbox")
          .attr("aria-label", `Select T${thing.id}`)
          .checked(picked)
          .on("change", ({ checked }) => messages.toggledPick(thing.id, checked)),
      h.a
        .class("rl")
        .attr("href", projectHref(project, view, thing.id))
        .attr("aria-current", selected ? "page" : undefined)
        .children(
          !look.pick && h.span.class("g").children(StatusGlyph(h, state)),
          h.span
            .class("rb")
            .children(
              h.span.class("t").children(thing.title),
              parent !== undefined &&
                h.span.class("ctx").children(`in T${parent.id} ${parent.title}`),
              Meta(h, index, thing, look, now),
              cue.length > 0 && h.span.class("m").children(...cue),
              leadClaim !== undefined &&
                h.span
                  .class("live-sub")
                  .children(
                    h.span.class("pdot", "agent").attr("aria-hidden", "true"),
                    h.span
                      .class("live-sub-t")
                      .children(
                        `T${leadClaim.id} ${leadClaim.title}`,
                        collapsedLive.length > 1 ? ` +${collapsedLive.length - 1} more` : "",
                      ),
                    leadClaim.claim !== undefined &&
                      h.span.class("live-sub-m").children(heldFor(leadClaim.claim.claimed_at, now)),
                  ),
            ),
        ),
    );
};

/** Whether a live claim is at least as recent as the thing's latest edit. */
const isClaimLatest = (thing: ListThing): boolean =>
  thing.claim !== undefined && thing.claim.claimed_at >= thing.updated_at;

/** What Recent / Activity says happened to a thing, matching the latest actor and time shown. */
export const recentVerb = (thing: ListThing): string =>
  thing.status === "done"
    ? "closed"
    : thing.status === "canceled"
      ? "canceled"
      : isClaimLatest(thing)
        ? "claimed"
        : thing.frontier === "reviewable"
          ? "needs review"
          : thing.frontier === "ready"
            ? "ready"
            : "updated";

/** One row of Recent / Activity feed: glyph, title, parent plan context, then actor, verb, id and time. */
export const RecentRow = <M>(
  h: Html.H<M>,
  thing: ListThing,
  index: ThingIndex,
  selected: boolean,
  now: number,
  project: string,
  view: ViewName = "recent",
) => {
  const parentId = thing.parent_ids?.[0];
  const parent = parentId !== undefined ? index.byId.get(parentId) : undefined;
  const claimLatest = isClaimLatest(thing);
  const actor = claimLatest ? thing.claim!.claimed_by : thing.updated_by;
  const at = claimLatest ? thing.claim!.claimed_at : thing.updated_at;
  return h.div
    .key(String(thing.id))
    .ref(RowRef.at(thing.id))
    .class("r", isClosed(thing) && "dim", selected && "on")
    .children(
      h.a
        .class("rl")
        .attr("href", projectHref(project, view, thing.id))
        .attr("aria-current", selected ? "page" : undefined)
        .children(
          h.span.class("g").children(StatusGlyph(h, thingState(thing))),
          h.span
            .class("rb")
            .children(
              h.span.class("t").children(thing.title),
              parent !== undefined &&
                h.span.class("ctx").children(`in T${parent.id} ${parent.title}`),
              h.span
                .class("m")
                .children(
                  ThingId(h, thing.id),
                  ActorName(h, actor),
                  h.span.children(recentVerb(thing)),
                  RelativeTime(h, at, now),
                ),
            ),
        ),
    );
};
