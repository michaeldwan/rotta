// The harnesses `rotta setup` knows, in the order it sets them up. Each is
// one module exporting a `HarnessAdapter` (adapter.ts).
import type { HarnessAdapter } from "./adapter.ts";
import { claudeCode } from "./claude-code.ts";
import { generic } from "./generic.ts";

export const adapters: ReadonlyArray<HarnessAdapter> = [claudeCode, generic];
