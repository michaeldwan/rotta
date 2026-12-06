import { Schema } from "effect";

// Who made a write, as separate parts: the person (user), the machine (host),
// the program (agent) and the agent's model and session. Any part can be
// missing; one with no parts set is no actor at all.

/** The parts of an actor, in the order they are stored and described. */
export const actorParts = ["user", "host", "agent", "model", "session"] as const;
export type ActorPart = (typeof actorParts)[number];

const part = (description: string) => Schema.optionalKey(Schema.String.annotate({ description }));

/** Who made a write: the parts that are set, each left out when it isn't. */
export const Actor = Schema.Struct({
  user: part("The person the write was made for."),
  host: part("The machine the write came from."),
  agent: part("The program that made the write, without its version."),
  model: part("The model the agent was running."),
  session: part("The agent's session."),
}).annotate({
  identifier: "Actor",
  description: "Who made a write: the user, host, agent, model and session that are known.",
});
export type Actor = typeof Actor.Type;

/**
 * The actor with only its nonblank parts, trimmed, in part order, or
 * undefined when none is set. A part may be given as undefined, for unset.
 */
export const normalizeActor = (actor: {
  readonly [K in ActorPart]?: string | undefined;
}): Actor | undefined => {
  const out: { -readonly [K in ActorPart]?: string } = {};
  for (const name of actorParts) {
    const value = actor[name]?.trim();
    if (value !== undefined && value !== "") out[name] = value;
  }
  return Object.keys(out).length === 0 ? undefined : out;
};

/** The agents whose MCP clients connect under another `clientInfo` name. */
const clientAgents = new Map([
  ["codex-mcp-client", "codex"],
  ["antigravity-client", "antigravity"],
]);

/**
 * The agent an MCP client is, from its trimmed `clientInfo` name: `codex` for
 * Codex (`codex-mcp-client`), `antigravity` for Antigravity
 * (`antigravity-client`), else the name itself.
 */
export const agentOfClient = (name: string | undefined): string | undefined => {
  const trimmed = name?.trim();
  return (trimmed && clientAgents.get(trimmed)) ?? trimmed;
};

/** An actor as one line for a message: its set parts, like `user md, agent claude-code`. */
export const describeActor = (actor: Actor): string =>
  actorParts
    .flatMap((name) => (actor[name] === undefined ? [] : [`${name} ${actor[name]}`]))
    .join(", ");
