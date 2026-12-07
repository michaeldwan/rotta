// The harnesses `rotta setup` knows, in the order it sets them up. Each is
// one module exporting a `HarnessAdapter` (adapter.ts). A new harness also needs an
// entry in identify.ts's `harnesses` table, for its session and model variables
// and process detection.
import type { HarnessAdapter } from "./adapter.ts";
import { antigravity } from "./antigravity.ts";
import { claudeCode } from "./claude-code.ts";
import { codexAdapter } from "./codex.ts";
import { generic } from "./generic.ts";
import { pi } from "./pi.ts";

export const adapters: ReadonlyArray<HarnessAdapter> = [
  claudeCode,
  codexAdapter,
  pi,
  antigravity,
  generic,
];
