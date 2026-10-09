import { assert, describe, it } from "@effect/vitest";
import { Headers } from "effect/http";
import { actorOf } from "../src/index.ts";

const none = { user: undefined, clientInfo: undefined, headers: Headers.empty };

describe("actorOf", () => {
  it("records a request with no user, clientInfo or headers, or only blank ones, with no parts", () => {
    assert.deepStrictEqual(actorOf(none), {});
    assert.deepStrictEqual(
      actorOf({
        user: " ",
        clientInfo: { name: "", version: "1.0" },
        headers: Headers.fromInput({ "X-Things-Host": "", "X-Things-Session": "  " }),
      }),
      {},
    );
  });

  it("records a client's name as the agent, without its version", () => {
    assert.deepStrictEqual(
      actorOf({ ...none, clientInfo: { name: "claude-code", version: "2.1.284" } }),
      { agent: "claude-code" },
    );
    assert.deepStrictEqual(actorOf({ ...none, clientInfo: { name: "pi", version: "" } }), {
      agent: "pi",
    });
  });

  it("takes the user from the identity and the host, session and model from the headers", () => {
    assert.deepStrictEqual(
      actorOf({
        user: "md",
        clientInfo: { name: "pi", version: "1" },
        headers: Headers.fromInput({
          "X-Things-Host": " laptop ",
          "X-Things-Session": "s-1",
          "X-Things-Model": "anthropic/claude-opus",
          "X-Things-Project": "things",
        }),
      }),
      {
        user: "md",
        host: "laptop",
        agent: "pi",
        model: "anthropic/claude-opus",
        session: "s-1",
      },
    );
    assert.deepStrictEqual(
      actorOf({ ...none, user: "md", headers: Headers.fromInput({ "x-things-session": "s-2" }) }),
      { user: "md", session: "s-2" },
    );
  });

  it("records Codex as agent codex, with the session and model from its turn metadata", () => {
    const codex = { name: "codex-mcp-client", version: "0.160.1" };
    const requestMetadata = {
      callId: "call-1",
      "x-codex-turn-metadata": {
        session_id: "codex-session",
        thread_id: "codex-session",
        turn_id: "turn-1",
        model: "gpt-5.5",
      },
    };
    assert.deepStrictEqual(actorOf({ ...none, clientInfo: codex, requestMetadata }), {
      agent: "codex",
      model: "gpt-5.5",
      session: "codex-session",
    });
    // A header still wins over the metadata; a blank one doesn't.
    assert.deepStrictEqual(
      actorOf({
        ...none,
        clientInfo: codex,
        headers: Headers.fromInput({ "X-Things-Session": "s-1", "X-Things-Model": " " }),
        requestMetadata,
      }),
      { agent: "codex", model: "gpt-5.5", session: "s-1" },
    );
    // Metadata of another shape is ignored.
    for (const metadata of [
      undefined,
      {},
      { "x-codex-turn-metadata": "codex-session" },
      { "x-codex-turn-metadata": { session_id: 7, model: null } },
    ]) {
      assert.deepStrictEqual(
        actorOf({ ...none, clientInfo: codex, requestMetadata: metadata }),
        { agent: "codex" },
        JSON.stringify(metadata),
      );
    }
  });
});
