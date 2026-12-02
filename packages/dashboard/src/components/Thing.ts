import type { View } from "@effect/ui";
import type { Html } from "@effect/ui/html";
import {
  actorInitial,
  actorLongName,
  actorName,
  actorTitle,
  avatarColor,
  type Actor,
} from "#domain/Actor";
import { fullTime, relativeTime } from "#domain/Time";
import {
  insideCue,
  stateLabel,
  stateTone,
  type ListThing,
  type Reason,
  type ThingIndex,
  type ThingState,
} from "#domain/Thing";
import { StatusGlyph } from "./Glyph.ts";

// View functions every area draws a thing's parts with, over the shared
// functions in #domain/Thing, #domain/Actor and #domain/Time. Each returns a
// builder, so a caller adds classes or children.

/** The state badge: glyph and word, coloured only for a state that has a colour. */
export const StateBadge = <M>(h: Html.H<M>, state: ThingState) =>
  h.span.class("badge", stateTone[state]).children(StatusGlyph(h, state, 12), stateLabel[state]);

/** The state's word alone, as a row's meta line says it, coloured for a state that has a colour. */
export const StateLabel = <M>(h: Html.H<M>, state: ThingState) =>
  h.span.class("lbl", stateTone[state]).children(stateLabel[state]);

/** The inside cue: "1 inside needs review" and the rest, each with its state's dot. Nothing for a note or a closed thing. */
export const InsideCue = <M>(h: Html.H<M>, index: ThingIndex, thing: ListThing) =>
  insideCue(index, thing).map((cue) =>
    h.span.key(cue.tone).class("cue", cue.tone).children(cue.text),
  );

/** A thing's id as a reference, `T12`, in the mono face. */
export const ThingId = <M>(h: Html.H<M>, id: number) =>
  h.span.class("mono", "tid").children(`T${id}`);

/**
 * A reason's words, each reference drawn by `ref`: a link in a row or on the
 * page, plain text where links don't fit.
 */
export const ReasonText = <M>(h: Html.H<M>, reason: Reason, ref: (id: number) => View.Input<M>) =>
  h.span
    .class("reason")
    .children(...reason.parts.map((part) => (typeof part === "string" ? part : ref(part.ref))));

/** The square avatar for an actor: its initial on its colour. */
export const Avatar = <M>(h: Html.H<M>, actor: Actor | undefined) =>
  h.span
    .class("av")
    .attr("aria-hidden", "true")
    .style({ background: avatarColor(actorName(actor)) })
    .children(actorInitial(actor));

/** An actor as a row names it: the avatar and one word, every part in the tooltip. `long` adds the model. */
export const ActorName = <M>(h: Html.H<M>, actor: Actor | undefined, long = false) =>
  h.span
    .class("actor")
    .attr("title", actorTitle(actor))
    .children(
      Avatar(h, actor),
      h.span.class("who").children(long ? actorLongName(actor) : actorName(actor)),
    );

/** A relative time with the full time in its tooltip: `<time>`. */
export const RelativeTime = <M>(h: Html.H<M>, iso: string, now: number) =>
  h.time.attr("datetime", iso).attr("title", fullTime(iso)).children(relativeTime(iso, now));
