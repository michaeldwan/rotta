import type { Actor } from "./Api.ts";

// Who made a write, as the dashboard shows it. The API sends an actor as the
// parts that are set: user (the person), host (the machine), agent (the
// program), model and session. Any can be missing, and an actor with none set
// is no actor at all.
//
// A row names an actor by one word, the agent when a program made the write
// and else the person ("claude-code", "md"), beside a small square avatar
// with its initial. The page adds the model ("claude-code claude-opus-4-5").
// A tooltip carries every part in full.

export type { Actor };

/** The parts of an actor, in the order they're shown. */
export const actorParts = ["user", "host", "agent", "model", "session"] as const;
export type ActorPart = (typeof actorParts)[number];

/** An actor's set parts, trimmed, or undefined when none is set. */
export const trimActor = (actor: Actor | undefined): Actor | undefined => {
  if (actor === undefined) return undefined;
  const out: { [K in ActorPart]?: string } = {};
  for (const name of actorParts) {
    const value = actor[name]?.trim();
    if (value) out[name] = value;
  }
  return Object.keys(out).length === 0 ? undefined : out;
};

/** A model without its provider prefix or a trailing date stamp: `anthropic/claude-opus-4-5-20251101` is `claude-opus-4-5`. */
export const shortModel = (model: string): string => {
  const slash = model.lastIndexOf("/");
  const name = slash >= 0 && slash < model.length - 1 ? model.slice(slash + 1) : model;
  return name.replace(/(.)-\d{8}$/, "$1");
};

/** The one word a row names an actor by: the agent, else the user, the host, the session; "someone" for none. */
export const actorName = (actor: Actor | undefined): string => {
  const a = trimActor(actor);
  return a?.agent ?? a?.user ?? a?.host ?? a?.session ?? "someone";
};

/** The page's longer form: the name, then the model when one is recorded. */
export const actorLongName = (actor: Actor | undefined): string => {
  const a = trimActor(actor);
  const model = a?.model;
  return model === undefined ? actorName(a) : `${actorName(a)} ${shortModel(model)}`;
};

/** The avatar's letter: the name's first, upper case; "?" for no actor. */
export const actorInitial = (actor: Actor | undefined): string => {
  const name = actorName(actor);
  return name === "someone" ? "?" : name.charAt(0).toUpperCase();
};

/** Every set part in full, one per line, for a tooltip: `user md`, `host maco`, …. */
export const actorTitle = (actor: Actor | undefined): string => {
  const a = trimActor(actor);
  if (a === undefined) return "";
  return actorParts
    .flatMap((name) => (a[name] === undefined ? [] : [`${name} ${a[name]}`]))
    .join("\n");
};

/** Whether a program made the write, rather than a person directly. */
export const byAgent = (actor: Actor | undefined): boolean => trimActor(actor)?.agent !== undefined;

/**
 * Muted avatar colours, none close to a state colour, each dark enough for
 * white text in both themes. A name always gets the same one.
 */
export const avatarColors = [
  "#5b4b8a",
  "#8a5a2b",
  "#2f6170",
  "#7a3f66",
  "#4d6b35",
  "#55565f",
] as const;

/** The avatar colour for a name: the same name always gets the same colour. */
export const avatarColor = (name: string): string => {
  let sum = 0;
  for (const char of name) sum += char.codePointAt(0) ?? 0;
  return avatarColors[sum % avatarColors.length]!;
};
