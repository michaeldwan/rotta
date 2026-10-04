import { describe, expect, it } from "vitest";
import {
  actorInitials,
  trimActor,
  actorPieces,
  actorText,
  actorTitle,
  byAgent,
  shortModel,
  shortSession,
} from "./actor";

describe("actorText", () => {
  it("reads the person, machine, agent, model and session apart", () => {
    expect(
      actorText({
        session: "6f1c2e8a-41b7-4c3e-9d2a-5e8f0b7c9a2b",
        agent: "claude-code",
        host: "maco",
        user: "md",
        model: "claude-opus-4-5",
      }),
    ).toBe("md@maco claude-code claude-opus-4-5 …7c9a2b");
  });

  it("tells md on maco in claude-code from md in pi", () => {
    const a = actorText({ user: "md", host: "maco", agent: "claude-code" });
    const b = actorText({ user: "md", agent: "pi" });
    expect(a).toBe("md@maco claude-code");
    expect(b).toBe("md pi");
  });

  it("shows whichever parts migrated history has", () => {
    expect(actorText({ agent: "claude-code" })).toBe("claude-code");
    expect(actorText({ user: "mdwan" })).toBe("mdwan");
    expect(actorText({ session: "01krqnn2mjq1pnf4g7xyzgxbwh" })).toBe("…zgxbwh");
    expect(actorText({ host: "maco", agent: "pi" })).toBe("@maco pi");
  });

  it("is empty for no actor, or one with only blank parts", () => {
    expect(actorText(undefined)).toBe("");
    expect(actorText({})).toBe("");
    expect(actorText({ user: "  " })).toBe("");
  });
});

describe("actorPieces", () => {
  it("separates every piece by a space except the host, which follows the user", () => {
    expect(actorPieces({ user: "md", host: "maco", agent: "pi" })).toEqual([
      { part: "user", before: "", text: "md" },
      { part: "host", before: "", text: "@maco" },
      { part: "agent", before: " ", text: "pi" },
    ]);
  });
});

describe("trimActor", () => {
  it("keeps the set parts, trimmed", () => {
    expect(trimActor({ user: " md ", host: "", agent: "pi" })).toEqual({
      user: "md",
      agent: "pi",
    });
    expect(trimActor({ host: " " })).toBeUndefined();
  });
});

describe("shortSession", () => {
  it("keeps the random end of a UUID, a ULID and a remote session id", () => {
    expect(shortSession("6f1c2e8a-41b7-4c3e-9d2a-5e8f0b7c9a2b")).toBe("…7c9a2b");
    expect(shortSession("01krqnn2mjq1pnf4g7xyzgxbwh")).toBe("…zgxbwh");
    expect(shortSession("session_016yBJBgmyLWGVNKZGHaS6pG")).toBe("…HaS6pG");
  });

  it("leaves a short id whole", () => {
    expect(shortSession("s1")).toBe("s1");
    expect(shortSession("abcdefgh")).toBe("abcdefgh");
  });
});

describe("shortModel", () => {
  it("drops the provider prefix and a trailing date stamp", () => {
    expect(shortModel("anthropic/claude-opus-4-5")).toBe("claude-opus-4-5");
    expect(shortModel("claude-opus-4-5-20251101")).toBe("claude-opus-4-5");
    expect(shortModel("openrouter/anthropic/claude-sonnet-4-5")).toBe("claude-sonnet-4-5");
    expect(shortModel("gpt-5")).toBe("gpt-5");
  });
});

describe("actorTitle", () => {
  it("lists every set part in full, one per line", () => {
    expect(
      actorTitle({
        user: "md",
        agent: "pi",
        model: "anthropic/claude-opus-4-5-20251101",
        session: "01krqnn2mjq1pnf4g7xyzgxbwh",
      }),
    ).toBe(
      "user md\nagent pi\nmodel anthropic/claude-opus-4-5-20251101\nsession 01krqnn2mjq1pnf4g7xyzgxbwh",
    );
    expect(actorTitle(undefined)).toBe("");
  });
});

describe("actorInitials and byAgent", () => {
  it("take the agent's initials when an agent made the write, else the user's", () => {
    expect(actorInitials({ user: "md", agent: "claude-code" })).toBe("cl");
    expect(byAgent({ user: "md", agent: "claude-code" })).toBe(true);
    expect(actorInitials({ user: "MD" })).toBe("md");
    expect(byAgent({ user: "md" })).toBe(false);
  });

  it("fall back to a neutral mark for no actor", () => {
    expect(actorInitials(undefined)).toBe("··");
    expect(actorInitials({ agent: " " })).toBe("··");
    expect(byAgent(undefined)).toBe(false);
  });
});
