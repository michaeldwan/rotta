# Model-consuming spawn points and per-harness override mechanics

Audit for `kwwcrfrjevcgjbj9`, feeding the wiring leaf `hpd3dg1998rf6b27` ("Wire the
tier policy into the prime topics"). No prime files are edited here — this is the
map, not the wiring.

## 1. Spawn-point inventory

Four places in the planning + execution lifecycle spawn a model-consuming subagent.

| # | Spawn point | Owning prime file / section |
|---|---|---|
| 1 | **Worker/implementor** — takes a claimed leaf to a review-clean diff | `prime/executing.md`, Drive loop step 2 (IMPLEMENT): "spawn a worker subagent, given the leaf id only... follows `things prime working`" |
| 2 | **Fresh-eyes verifier** — walks a leaf's conditions against the artifact | `prime/executing.md`, Drive loop step 3 (ACCEPT): "Spawn a fresh-context agent that is NOT the implementer's context... per `things prime verifying`" |
| 3 | **Code-review fan-out** — the scout + parallel lenses + challenge agents inside a code review | Reached from `prime/working.md` step 5 (CODE REVIEW): "run a code review using the project's configured code review skill." The fan-out itself (scout, lenses, adjudication) is NOT owned by prime — it's owned by whatever code review skill the project has configured (Phase 3–6 of the one installed on this auditing machine, at `~/.dotfiles/home/dot_agents/skills/code-review/SKILL.md`). Prime pins only the invocation tier; the skill owns its own internal tiering and prime must not override it (per the inherited plan context on this leaf). |
| 4 | **Planning blind review** — reviews a freshly filed plan for executability/wiring/gaps | `prime/planning.md`, "HAND TO FRESH EYES": "Spawn a subagent to review the filed plan — never review your own plan in the context that wrote it." |

A fifth, non-distinct occurrence: `prime/executing.md` Finish reuses the same
fresh-eyes mechanism as spawn point 2 for the plan-level close ("Use fresh eyes if
available, self-review fallback if not") — same spawn point, not a new one.

Today none of `executing.md`, `working.md`, `verifying.md`, or `planning.md` name a
model or pass one to the harness's spawn call at any of these four points — each
spawn silently inherits whatever model the orchestrator session is running on. That
silence is the gap leaf B (`hpd3dg1998rf6b27`) wires shut.

## 2. Per-harness override mechanism

| Harness | Can override a spawned subagent's model per dispatch? | Mechanism |
|---|---|---|
| **claude-code** | Yes | The `Agent` tool takes a `model` parameter per call ("Optional model override for this agent. Takes precedence over the agent definition's model frontmatter. If omitted, uses the agent definition's model, or inherits from the parent. Ignored for `subagent_type: "fork"`"). Confirmed from this session's own live Agent tool schema. |
| **pi** | Yes, but only via an installed extension, not pi core | Pi's core CLI has no built-in subagent-spawn tool — `pi --help` lists only session-level `--provider`/`--model` flags for the whole process, no spawn primitive. Subagent spawning is entirely extension-provided. On this machine, `@gotgenes/pi-subagents` is installed as a user-level pi package (`~/.pi/agent/settings.json`, `pi list` both confirm it — this is a global install, not scoped to this project); its `subagent` tool takes a `model` parameter directly on the call ("`provider/modelId` or fuzzy name", default "inherit parent" — `node_modules/@gotgenes/pi-subagents/README.md` tool table). So override is possible per dispatch, but the mechanism is transport supplied by whichever extension is installed, matching `prime/executing.pi.md`'s existing instruction to treat pi extension subagents as transport only, never workflow authority. If a different or no subagent extension were installed, this mechanism would not exist. |
| **opencode** | No per-call override found in docs | OpenCode's own docs (`opencode.ai/docs/agents/`) describe model selection as static, per-agent-type config (`agent.<name>.model` in `opencode.jsonc`) or inherited from the invoking agent ("subagents will use the model of the primary agent that invoked the subagent" when unset). No documented parameter on the Task tool call itself sets a model at dispatch time; multiple open GitHub issues (anomalyco/opencode #6651, #11215, #17595) ask for exactly this and are unresolved. **Flag: cannot override per-spawn** — the only lever is picking a differently-configured named agent, or running the orchestrating session itself on the desired tier. |
| **codex** | No per-call override found in docs | OpenAI's Codex CLI docs (`developers.openai.com/codex/subagents`) describe model selection via custom agent definition files (`~/.codex/agents/<name>.md` or `.codex/agents/`), each with its own `model` field that fields inherit from the parent session when omitted. No documented CLI/tool syntax overrides model on an individual spawn call. **Flag: cannot override per-spawn** — same shape as opencode: override means selecting a pre-configured agent type, not passing a model value at dispatch time. |

**Consequence for leaf B:** claude-code and pi guidance can say "set `model` on
the spawn call." opencode and codex guidance has to be different — either define
per-tier named agent configs (`.opencode/agent/<tier>.md`, `.codex/agents/<tier>.md`)
ahead of time and dispatch by agent name, or fall back to running the whole
execution session on the target tier when no per-spawn lever exists. This lines up
with the fallback `prime/executing.md` already describes for harnesses that can't
spawn a subagent at all ("follow `things prime working` yourself... and say
explicitly that you're doing so") — the same shape of degrade, one level up.

Only claude-code and pi have prime overlays today (`executing.claude-code.md`,
`executing.pi.md`); opencode and codex fall through to the base `executing.md`
with no harness-specific guidance at all — that gap is exactly where leaf B needs
to add overlay content once it defines opencode/codex guidance.

## 3. Pi's reachable models — verified against source

`evals/src/agent-runtime.ts` (not memory) is ground truth for pi's reachable
models in this repo's eval harness:

```
export const defaultGatewayModelId = "workers-ai/@cf/moonshotai/kimi-k2.6" as const;

export const cloudflareGatewayModelIds = [
  "workers-ai/@cf/moonshotai/kimi-k2.6",
  "workers-ai/@cf/moonshotai/kimi-k2.7-code",
  "workers-ai/@cf/zai-org/glm-4.7-flash",
  "workers-ai/@cf/nvidia/nemotron-3-120b-a12b",
] as const;
```

Confirmed: `kimi-k2.6` (default), `kimi-k2.7-code`, `glm-4.7-flash`,
`nemotron-3-120b-a12b`, all reached through the Cloudflare AI Gateway
(`createCloudflareGatewayModel`, provider `cloudflare-ai-gateway`). This matches
what memory claimed, now verified against the current file rather than trusted
from recall.

Note this list is specifically the eval harness's reachable-model set
(`evals/src/agent-runtime.ts`), used for grading `things` behavior across models —
it is not necessarily the same list a live interactive `pi` session in this
environment can reach (that depends on `pi`'s own configured providers, e.g.
`~/.pi/agent/config.toml` / auth.json). For the tier-policy wiring, this is the
right ground truth: it's the file leaf B and any eval-backed verification will
actually read.

## 4. Tier vocabulary — confirmed verbatim, no `model-selection` skill exists

The code review skill installed on this auditing machine
(`~/.dotfiles/home/dot_agents/skills/code-review/SKILL.md`), Phase 5 ("Where the
money goes") — quoted here as the source of the tier vocabulary; a different
project's configured code review skill lives at whatever path that project
uses:

> Tiers are functional, so this skill doesn't rot as models change: **cheap** =
> the fastest small model available, **standard** = the default workhorse,
> **deep** = the most capable. Map tiers to concrete models using whatever the
> harness provides — and if a `model-selection` skill is installed, let it
> override, since that's the one place kept current as models ship.

The plan's tier vocabulary (cheap/standard/deep) in the inherited context on this
leaf matches this verbatim — same three names, same definitions ("fastest small
model," "default workhorse," "most capable").

Checked for an installed `model-selection` skill: none exists. Searched
`~/.claude/skills`, `~/.agents/skills`, and a broader filesystem sweep for
`*model-selection*` — no matches anywhere. The code review skill's own text
already anticipates this ("if a `model-selection` skill is installed, let it
override... none exists today — reference it for parity, don't depend on it") —
leaf B should reference the skill name for forward compatibility but cannot
depend on it existing.
