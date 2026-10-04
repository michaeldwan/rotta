import type { Actor } from "./types";

// Who made a write, as the dashboard shows it. The API sends an actor as the
// parts that are set: user (the person), host (the machine), agent (the
// program), model and session. Any of them can be missing — history migrated
// from single text values usually has one part — and an actor with none set is
// no actor at all.
//
// The compact form keeps the parts apart by position and punctuation:
// `md@maco claude-code claude-opus-4-5 …7c9a2b` is md on the machine maco,
// through Claude Code on that model, in that session; `md pi` is md through pi
// with no machine recorded. Two parts are shortened because they are long: the
// model drops its provider prefix and date stamp, and a session id keeps its
// last six characters (shortModel, shortSession). actorTitle carries every part
// in full.

/**
 * The parts of an actor, in the order they're shown: the same list as the
 * core's `actorParts`, which the SPA can't import without bundling effect.
 * The check below fails to compile when the two disagree.
 */
export const ACTOR_PARTS = ["user", "host", "agent", "model", "session"] as const;
export type ActorPart = (typeof ACTOR_PARTS)[number];
const everyPartListed: [ActorPart, keyof Actor] extends [keyof Actor, ActorPart] ? true : never =
  true;
void everyPartListed;

/** An actor's set parts, trimmed, or undefined when none is set. */
export function trimActor(actor: Actor | undefined): Actor | undefined {
  if (actor === undefined) return undefined;
  const out: { [K in ActorPart]?: string } = {};
  for (const name of ACTOR_PARTS) {
    const value = actor[name]?.trim();
    if (value) out[name] = value;
  }
  return Object.keys(out).length === 0 ? undefined : out;
}

// SESSION_KEEP is how many characters a shortened session id keeps: its last
// ones, the random end of every form seen so far — a UUID, a ULID (whose head is
// a timestamp, shared by sessions started minutes apart) and Claude Code's
// remote `session_…` ids (whose head is that prefix).
const SESSION_KEEP = 6;

/** A session id short enough for a line: `…` and its last six characters. */
export function shortSession(session: string): string {
  return session.length <= SESSION_KEEP + 2 ? session : `…${session.slice(-SESSION_KEEP)}`;
}

/**
 * A model short enough for a line: without its provider prefix or a trailing
 * date stamp, so `anthropic/claude-opus-4-5-20251101` is `claude-opus-4-5`.
 */
export function shortModel(model: string): string {
  const slash = model.lastIndexOf("/");
  const name = slash >= 0 && slash < model.length - 1 ? model.slice(slash + 1) : model;
  return name.replace(/(.)-\d{8}$/, "$1");
}

/**
 * The compact form's pieces, in part order, each with what separates it from
 * the piece before: nothing for the first piece and for the host, whose text
 * starts with `@` (`md@maco`, or `@maco` with no user), else a space. A part
 * that isn't set has no piece.
 */
export function actorPieces(
  actor: Actor | undefined,
): { part: ActorPart; before: string; text: string }[] {
  const a = trimActor(actor);
  if (a === undefined) return [];
  const pieces: { part: ActorPart; before: string; text: string }[] = [];
  for (const part of ACTOR_PARTS) {
    const value = a[part];
    if (value === undefined) continue;
    const before = pieces.length === 0 || part === "host" ? "" : " ";
    pieces.push({ part, before, text: shortPart(part, value) });
  }
  return pieces;
}

function shortPart(part: ActorPart, value: string): string {
  if (part === "host") return `@${value}`;
  if (part === "model") return shortModel(value);
  if (part === "session") return shortSession(value);
  return value;
}

/** The compact form as plain text, the same text ActorName renders. Empty for no actor. */
export function actorText(actor: Actor | undefined): string {
  return actorPieces(actor)
    .map((p) => p.before + p.text)
    .join("");
}

/** Every set part in full, one per line, for a tooltip: `user md`, `host maco`, …. */
export function actorTitle(actor: Actor | undefined): string {
  const a = trimActor(actor);
  if (a === undefined) return "";
  return ACTOR_PARTS.flatMap((name) => (a[name] === undefined ? [] : [`${name} ${a[name]}`])).join(
    "\n",
  );
}

/** Whether a program made the write, rather than a person directly: the actor has an agent. */
export function byAgent(actor: Actor | undefined): boolean {
  return trimActor(actor)?.agent !== undefined;
}

/**
 * Two lowercase characters for an avatar: from the agent when a program made the
 * write, else from the user, the host, then the session. `··` for no actor.
 */
export function actorInitials(actor: Actor | undefined): string {
  const a = trimActor(actor);
  const name = a?.agent ?? a?.user ?? a?.host ?? a?.session;
  return name ? name.slice(0, 2).toLowerCase() : "··";
}
