/**
 * OpenCode things Plugin
 *
 * Integrates the things task tracker with OpenCode.
 *
 * Features:
 * - Context injection via `things prime` on session start and after compaction
 * - Slash commands for common things operations
 */

import type { Plugin, PluginInput } from "@opencode-ai/plugin";

type OpencodeClient = PluginInput["client"];

function isShellError(err: unknown): err is { exitCode: number } {
  return (
    typeof err === "object" &&
    err !== null &&
    "exitCode" in err &&
    typeof (err as { exitCode: unknown }).exitCode === "number"
  );
}

async function getSessionContext(
  client: OpencodeClient,
  sessionID: string,
): Promise<
  | { model?: { providerID: string; modelID: string }; agent?: string }
  | undefined
> {
  try {
    const response = await client.session.messages({
      path: { id: sessionID },
      query: { limit: 50 },
    });

    if (response.data) {
      for (const msg of [...response.data].reverse()) {
        if (msg.info.role === "user" && "model" in msg.info && msg.info.model) {
          return { model: msg.info.model, agent: msg.info.agent };
        }
      }
    }
  } catch {
    // fall through
  }

  return undefined;
}

const AVAILABILITY_HINT =
  "things task tracker is installed but not initialized for this project. " +
  "To set up task tracking, run `things` in the project root.";

async function injectThingsContext(
  client: OpencodeClient,
  $: PluginInput["$"],
  sessionID: string,
  context?: {
    model?: { providerID: string; modelID: string };
    agent?: string;
  },
): Promise<void> {
  let text: string;

  try {
    const primeOutput = await $`things prime`.text();
    text = primeOutput.trim();
    if (!text) return;
  } catch (err: unknown) {
    // 127 = command not found — skip silently.
    if (isShellError(err) && err.exitCode !== 127) {
      text = AVAILABILITY_HINT;
    } else {
      return;
    }
  }

  try {
    await client.session.prompt({
      path: { id: sessionID },
      body: {
        noReply: true,
        model: context?.model,
        agent: context?.agent,
        parts: [{ type: "text", text, synthetic: true }],
      },
    });
  } catch {
    // skip silently
  }
}

export const ThingsPlugin: Plugin = async ({ client, $ }) => {
  return {
    event: async ({ event }) => {
      if (event.type === "session.created") {
        const sessionID = event.properties.info.id;
        await injectThingsContext(client, $, sessionID);
      }

      if (event.type === "session.compacted") {
        const sessionID = event.properties.sessionID;
        const context = await getSessionContext(client, sessionID);
        await injectThingsContext(client, $, sessionID, context);
      }
    },

    config: async (config) => {
      config.command = {
        ...config.command,
        "things:ready": {
          description: "Show the things ready to work on",
          template:
            "Run `things ready` and show the actionable things with their details.",
        },
        "things:list": {
          description: "List the planned things",
          template:
            `Run \`things list --filter '{"status": ["planned"]}'\` and summarize the things.`,
        },
      };
    },
  };
};
