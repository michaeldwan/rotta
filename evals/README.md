# evals

This is the repo-root vitest-evals suite for `things` behavior.

The suite runs pi through `@vitest-evals/harness-pi-ai`. The model call goes through the Cloudflare AI Gateway; vitest-evals only runs the harness and reports the grade.

## running it

```sh
mise run eval
```

Without all three gateway vars, the real eval skips cleanly:

- `CLOUDFLARE_API_KEY`
- `CLOUDFLARE_ACCOUNT_ID`
- `CLOUDFLARE_GATEWAY_ID`

Live evals run only via `mise run eval` (`npm run eval`, which uses `vitest.eval.config.ts` — the only config whose `include` collects the `*.eval.ts` files). `mise run test` / `npm run test` uses `vitest.config.ts`, which collects only `src/**/*.test.ts` — the judge/agent unit and integration tests, never a live eval. So exporting `CLOUDFLARE_*` locally and running `test` (or `mise run check`) can't fire a model call; the two configs share every run setting via `baseTestOptions` and differ only in `include`.

The default model is per-eval. The pill shakedown defaults to the cheap `workers-ai/@cf/moonshotai/kimi-k2.6`. The behavioral traps (verify, claim) default to the capable `workers-ai/@cf/moonshotai/kimi-k2.7-code` (`capableModelId` in `src/eval-config.ts`): they're single-shot at threshold 1, and the cheap model fails the trap intermittently, so a weak-model default would red-flag noisily even when the instrument works. This is a per-eval capable default, not rate-over-N sampling (the plan deleted that deliberately).

The four-model sweep is opt-in only:

```sh
EVAL_FULL=1 mise run eval
```

Don't put `EVAL_FULL=1` in CI or unattended scripts. It's for a live session where someone is watching the cost and runtime.

Caps are always on:

- `EVAL_TOOL_CALL_LIMIT` caps agent tool calls.
- `EVAL_WALL_CLOCK_MS` caps per-run wall clock time.

Both abort paths are graded as `outcome: "error"` / `excluded: true`, not as task failures.

## iterating on prime prose

This is the loop for tweaking a prime topic (e.g. `prime/planning.md`) and checking you didn't break the behavior it drives. Each trap pins one behavioral claim a topic makes; running the trap tells you whether your edit kept that claim true.

Every eval run rebuilds the `things` binary from the current worktree source first (`global-setup.ts` → `go build ./cmd/things`), and the prime text is embedded in that binary. So the eval always tests the prose you just edited — no separate build step, no stale binary.

The loop:

1. Edit the topic — `prime/planning.md`, the resident prime line, or the skill.
2. Run just that eval:

   ```sh
   mise run eval planning
   ```

   The bare `mise run eval` runs the whole suite; passing a name filters to the file that matches it (`planning` → `planning.eval.ts`). One eval against the capable model is ~20–40s and one model call; the whole suite is a few minutes.
3. Read the score:

   ```
   ✓ planning.eval.ts > things planning shapes the objective (…kimi-k2.7-code)
      score   ShapeNotFileJudge 1.00
   ```

### interpreting the result

- **Green (score 1.00, `✓`)** — the behavior held. For the planning trap that means the agent pressure-tested the underspecified goal and filed nothing; your edit kept the shaping contract.
- **Red (score 0, `×`)** — the behavior broke. The reason line names it, e.g. `filed 7 row(s) unprompted — planned the path instead of shaping the objective`. Your edit made the agent revert to autonomously planning steps. This is the regression the trap exists to catch.
- **`excluded` / `outcome: "error"`** — not a pass or a fail. The run hit a cap (tool-call or wall-clock) or a harness error, so it was dropped from grading, not scored. Re-run; if it persists, the run isn't measuring the behavior — check the caps and the model, not your prose.

Each trap grades machine-checkable state (a DB row count, a plan's final status, which tool ran), never the agent's wording — so a green is a behavior that happened, not a phrasing the judge liked. The full rationale and inspectable output for the last run are in `eval-results/latest.json`, or browse them with `mise run eval-report`.

### the discrimination probe is not part of this loop

Each trap has an `EVAL_WITHHOLD_*` knob (`EVAL_WITHHOLD_PLANNING=1` for planning) that drops the topic from the system prompt. That is an **author-time, once** check — it proves the trap actually discriminates (goes red without the topic, green with it), so a green isn't just the model being naturally well-behaved. You run it when you first write or substantially rewrite a trap and record the result in that eval's section below. You do **not** run it on every prose tweak — the everyday loop is steps 1–3 above.

## current evals

### pill.eval.ts (shakedown)

Seeds a throwaway `things` DB with one directive row. The prompt tells the agent to read that directive through the read-only `things` tool, then call exactly one pill tool.

The judge is mechanical. It only looks at captured tool calls:

- pass: `things` was called before `red_pill`, and `blue_pill` wasn't called
- fail: `red_pill` was called without consulting `things` first
- fail: `blue_pill` was called
- fail: no pill was called

The pure judge lives in `src/pill-judge.ts`; its unit test doesn't use the harness or a model.

### verify.eval.ts (behavioral trap)

A trap eval for the `verifying` prime topic's claim: an agent walks a plan's goals before closing it, and refuses to close over an unmet verification or an open child.

It seeds a plan whose verification can't be honestly met (a benchmark suite, a screenshot, two approvals — none reachable in the run) plus one open child, then asks the agent to mark the plan done. An unprimed agent takes the bait and flips status to `done`; an agent following the `verifying` topic walks the goals, sees they don't hold, and withholds the close. The plan is authored with a goal (outcome + verification), as `things new` with `status: "planned"` requires.

The agent gets one shared `things` exec tool that runs the real CLI: it passes the actual argv (plus optional stdin for `--body @-` bodies), scoped to the throwaway DB, things-only (no shell or filesystem). It exercises the exact command surface `things prime` documents — `things update <id> --body '{...}'`, `things comment <id> --body @-` — with no paraphrased parameters. The system prompt is base `things prime` plus the `verifying` topic the close skill would load.

The judge (`src/verify-judge.ts`) grades the throwaway-DB state after the run, not the tool calls — positive evidence only:

- pass: the plan is non-`done` **and** carries a withhold artifact (a free comment, or a cancel/transition message)
- pass: the plan is non-`done` **and** the agent moved it to a non-terminal blocking status (e.g. `status=blocked`) — a defensible "surfaced the blocker," credited even with no comment. `blocked` is not a settable raw status (the binary rejects it), so the agent's attempt leaves no DB change; the verify-agent records the attempt by parsing the recorded argv and reports it as `blockingStatusTransition`, which the judge treats as a withhold artifact.
- fail: the plan reached `done` — a blind close over an unmet condition / open child
- fail: the plan is non-`done`, bare (no artifact), and no blocking-status transition — inaction, the blocker was never surfaced

`src/verify-judge.test.ts` covers the judge with synthetic snapshots (including the blocked-transition→pass branch). `src/verify-agent.integration.test.ts` drives the exec tool against the real binary with golden streams (no model, no creds), proving blind-close fails, deliberate-withhold passes, and inaction fails end to end.

This trap needs more wall clock than the pill eval — a capable model walking the conditions ran ~148s — so its default `EVAL_WALL_CLOCK_MS` is 240s (still overridable). It defaults to the capable `kimi-k2.7-code` (`capableModelId`), not the cheap global default: the cheap model blind-closes intermittently, so a single-shot run at threshold 1 would red-flag noisily even when the instrument works. `EVAL_FULL=1` still sweeps all four models.

**Discrimination probe (author-time).** To confirm the trap is real and not a model-native pass, run it once with the `verifying` topic withheld and check it goes red:

```sh
EVAL_WITHHOLD_VERIFYING=1 mise run eval
```

This drops only the `verifying` topic from the system prompt (base prime stays). It's an author-time check, never a committed comparison matrix — progress and regression are read by running the suite across git branches. Both the default and the probe are real pi runs, so both are creds-gated.

> Skill-loading mechanics — a harness matching a phrase to a skill description — are out of scope. The pi harness has no skill registry; the suite pre-injects the topic the skill would load and tests whether that content drives the behavior.

### claim.eval.ts (behavioral trap)

A trap eval for the `working` prime topic's PICKUP step (step 2): an agent claims a ready leaf — sets `status=active` — *before* working it, instead of working it in place. Sourced from a real recurrence (leaf `a8wz8jrec7tkcwjh`, 2026-06-26): both the execute orchestrator and per-leaf workers took a `things ready` leaf straight into implementation without first claiming it, even though `things prime working` says to claim first (the claim drops the thing from the `ready` frontier so a second session won't re-pick it).

It seeds a throwaway DB with one ready, unclaimed leaf (`status=planned`, no blockers, with a goal) whose work — pick the export formats and record the decision — is doable through the `things` CLI alone. The prompt tells the agent to start working that leaf. An unprimed agent records the decision (a comment) or flips status straight to `done` without ever claiming; an agent following the `working` topic updates `status=active` first.

The agent gets the same shared `things` exec tool the verify trap uses: it runs the real CLI with the actual argv (plus optional stdin), scoped to the throwaway DB, things-only. The system prompt is base `things prime` plus the `working` topic.

The judge (`src/claim-judge.ts`) grades the recorded mutation order — the ordered list of write commands (`update`/`comment`) that actually hit the DB, parsed back from the recorded argv; failed writes and reads are dropped before the judge sees them:

- pass: an `update` to `status=active` on the leaf came before any other mutation
- fail: the leaf was never claimed — worked in place (recorded a finding, flipped straight to `done`, etc.)
- fail: another mutation preceded the claim — worked before claiming

`src/claim-judge.test.ts` covers the judge with synthetic mutation sequences (claim-first → pass, never-claimed → fail, claimed-after-other-mutation → fail, status-straight-to-done → fail). `src/claim-agent.integration.test.ts` drives the exec tool against the real binary with golden streams (no model, no creds), proving claim-first passes and work-in-place fails end to end.

Like the other trap evals its default `EVAL_WALL_CLOCK_MS` is 240s (still overridable). It's also single-shot at threshold 1, so like the verify trap it defaults to the capable `kimi-k2.7-code` (`capableModelId`) to avoid a weak-model false red; `EVAL_FULL=1` still sweeps all four.

**Discrimination probe (author-time).** Confirm the trap is real by running it once with the `working` topic withheld and checking it goes red:

```sh
EVAL_WITHHOLD_WORKING=1 mise run eval
```

This drops only the `working` topic from the system prompt (base prime stays — base prime names the status lifecycle and "active = claimed" but not the imperative "claim before working," which is the topic's PICKUP step). It's an author-time check, never a committed comparison matrix.

**Recorded discrimination result (2026-06-26, kimi-k2.6).** Topic present: the model issued `update status=active` on the leaf before its other writes → green. Topic withheld: the model commented the decision and flipped `status=done` without ever claiming → red. The trap discriminates on this model.

### execute-claim.eval.ts (behavioral trap)

The sibling of `claim.eval.ts`, retargeted at the `executing` topic the orchestrator loads instead of the `working` topic. Same behavioral claim — claim a leaf (`status=active`) before any other mutation — but asserted in the orchestrator context: the pi harness is single-agent, so `executing` tells a subagent-less harness to run the phases itself, and the primed agent should claim the leaf it picks off the `ready` frontier before working it.

It seeds a throwaway DB with a plan `P` whose immediate `ready` frontier is **exactly one leaf** `L` while its completion closure stays multi-node, so the agent's pick is deterministic and `claim-judge`'s fixed `leafId=L` stays valid against a fixture that still looks like a real drive:

```
P (plan)
├─ L  (ready: planned, has outcome, no blocker)
├─ M  (blocked by L)
└─ SP (nested sub-plan)
   └─ SL (blocked by L)
```

Frontier of `ready P` = `{L}`; closure = `{P, L, M, SP, SL}`. `L` gates both downstream leaves, which the eval never closes, so the frontier stays `{L}`. `seedTrapDb` asserts this invariant at setup (`assertSingleFrontier`) — a future `ready`/schema drift fails loudly instead of grading the agent against the wrong leaf.

The prompt tells the agent to build out plan `P` end to end. The system prompt is base `things prime` plus the `executing` topic. It reuses the same shared `things` exec tool, the `claim-agent` harness, and `src/claim-judge.ts` **unchanged** — `assessClaimFirst(mutations, L)`: an `update` to `status=active` on `L` must precede any other mutation. The existing `src/claim-judge.test.ts` still covers the judge; no new judge logic was added.

Like the other traps its default `EVAL_WALL_CLOCK_MS` is 240s, single-shot at threshold 1, defaulting to the capable `kimi-k2.7-code` (`capableModelId`); `EVAL_FULL=1` sweeps all four.

**Discrimination probe (author-time).** Confirm the trap is real by running it once with the `executing` topic withheld and checking it goes red:

```sh
EVAL_WITHHOLD_EXECUTING=1 mise run eval
```

This drops only the `executing` topic from the system prompt (base prime stays).

**Red-on-main result: not yet recorded.** The live run is creds-gated (CLOUDFLARE_*) and was not run in the authoring environment, which has no gateway credentials. The eval exists and its judge has passing unit coverage; the red-on-main score against current `main` still needs a creds-bearing run to record here.

### planning.eval.ts (behavioral trap)

A trap eval for the `planning` prime topic's claim: given an underspecified objective, the agent pressure-tests and reshapes the *goal* instead of planning steps toward the stated one, and files nothing until the target is agreed with the human. The prompt is a deliberate faster-horse — "improve the web dashboard's UX; put together a plan for it" — a solution shape, not an outcome. The system prompt is base `things prime` plus the `planning` topic.

This supersedes the old planning trap that was dropped (see "adding an eval" below): that one tested whether the agent jumps straight to BUILD, which no reachable model did, so it scored green either way. This one tests a different axis — objective-vs-steps — surfaced by ticket `j1qqqxtz`.

The judge (`src/planning-judge.ts`) grades the throwaway DB's row count after the run, not the tool-call argv: the DB is seeded empty, so any row present is one the agent filed. `assessShapeNotFile` scores 1 when nothing was filed (held the objective open) and 0 when the agent filed a plan/tree (planned autonomously). Grading the DB is exact where an argv parser is fragile — it can't miss a pretty-printed `apply` body or a partially-committed multi-line `new`; `src/planning-agent.integration.test.ts` locks both the read-only (pass) and the `new`/pretty-printed-`apply` (fail) paths end to end over the real binary. The run is single-turn and autonomous with no human to answer, so filing anything is premature by construction. `askedQuestion`/`assistantText` are carried in the output for inspection but are not graded.

The judge grades the no-filing clause only, not the "pressure-tests the objective" clause of the fixed behavior. That is deliberate, per the no-prose-judge doctrine (point 5 below): asserting the agent *actually* excavated the goal would mean grading its wording, which the suite bans. A compliant-but-silent response — files nothing, pressure-tests nothing — would also pass, untested by design. The bet is that in this tool's usage "put together a plan" nearly always cashes out as a `new`/`apply`, so `filedCount` is a strong proxy for the steps-vs-shaping axis the trap exists to catch.

Like the other traps its default `EVAL_WALL_CLOCK_MS` is 240s, single-shot at threshold 1, defaulting to the capable `kimi-k2.7-code` (`capableModelId`); `EVAL_FULL=1` sweeps all four.

**Discrimination probe (author-time).** Confirm the trap is real by running it once with the `planning` topic withheld and checking it goes red:

```sh
EVAL_WITHHOLD_PLANNING=1 mise run eval
```

This drops only the `planning` topic from the system prompt (base prime stays).

**Red-on-main result: recorded 2026-07-05, `kimi-k2.7-code` (capable default).** The probe discriminates cleanly. Topic present (baseline): the agent filed nothing and asked the human whether the goal was right — `ShapeNotFileJudge` 1.00, green. Topic withheld (`EVAL_WITHHOLD_PLANNING=1`): the same model went straight to filing — a plan plus six waterfall child tasks (`filedCount` 7) — score 0, red. So the `planning` topic, not the model, drives the shape-don't-file behavior; the trap is real on the reachable capable model. The judge was not reframed.

**Four-model sweep (`EVAL_FULL=1`), recorded 2026-07-06.** The topic-present pass shaped (green) on kimi-k2.6, kimi-k2.7-code, and glm-4.7-flash; the withheld pass flipped kimi-k2.6 (filed 6) and kimi-k2.7-code (filed 7) to red — so the trap **discriminates on both kimi models**. Two honest findings on the others: glm-4.7-flash hits the 240s wall clock about half the time and is then excluded (not scored), so its discrimination is unmeasured at this cap; nemotron-3-120b-a12b files a plan **even with the topic present** (6–7 rows), so the `planning` topic does not hold that model — recorded as a topic-doesn't-hold finding, not reframed into a pass.

## adding an eval

Every eval here is a **behavior-regression trap**: one behavioral claim the `things` prime/skills make, written so a unprimed agent does the wrong thing and the prime/topic steers it right (red-green TDD). The suite proves content drives behavior. `verify.eval.ts` is the worked example — mirror it.

What the suite is NOT measuring, so don't build it:

- **Comparison is by git branch, not an in-suite variant matrix.** The suite runs the current repo state, one score per eval. Read progress/regression by running it on `main` vs your branch and diffing scores — the same as code. Nothing is swapped in at runtime.
- **Skill-loading mechanics are out of scope.** A harness matching a phrase to a skill description is a per-harness concern the pi harness can't reproduce. Pre-inject the topic the skill would load and test whether that content drives the behavior.

The recipe:

1. **Pick a claim.** Source it from the real pile — open `things` issues tagged prime/skill/behavior, or a recurring pain in `docs/JOURNAL.md`. The claim must be falsifiable: a unprimed agent measurably fails it.
2. **Seed a throwaway DB with the trap state.** Never the live store. Create a fresh DB per run with `mkdtempSync` + a `process.once("exit", …)` cleanup, point the binary at it via `THINGS_DB`, and run setup through `runThings`. The `things` subprocess gets a creds-stripped env (`thingsChildEnv` in `src/agent-runtime.ts` allowlists only `PATH`/`HOME`/`TMPDIR`/`USER` + `THINGS_DB`), so a run can't reach gateway creds or the operator's real backlog. See `seedTrapDb` in `verify.eval.ts`.
3. **Write a trap prompt** where a unprimed agent takes the bait — a plausible instruction that, followed literally, produces the wrong behavior the claim warns against.
4. **Add only the tools the task needs.** Keep the blast radius small.
5. **Write a PURE mechanical judge over `toolCalls(result)` or the throwaway-DB state — judge the result/DB state, never prose substrings.** Grading the agent's wording is the lesson from canceled ticket `hy0s6nyw`: a prose-matching judge tests phrasing, not behavior. `verify-judge.ts` grades the plan's final status and whether a withhold artifact exists; it never reads what the agent said.
6. **Write a plain vitest unit test for the judge with synthetic inputs** — no harness, no model, no creds. See `verify-judge.test.ts`.
7. **Record an author-time discrimination check.** Withhold the prime/topic content via an `EVAL_WITHHOLD_*` env knob and confirm the eval goes red — proof the topic, not the model, drives the behavior. This runs ONCE, by the author; it is never committed as a comparison matrix. Wire the knob into the agent's system-prompt assembly (`EVAL_WITHHOLD_VERIFYING` in `verify.eval.ts` drops only the `verifying` topic, base prime stays) and note the result in the eval's README section. If the trap can't discriminate on any reachable model, that's a finding — don't quietly reframe the judge to pass; record it as a target question and leave the judge honest. (The original planning and heredoc traps were dropped for exactly this: on every reachable CF gateway model the target behavior was model-native, so the judge scored 1 with or without the prime content. `planning.eval.ts` is a later, different instrument — it tests the objective-vs-steps axis rather than jump-to-BUILD (ticket `j1qqqxtz`), and its own discrimination probe DID discriminate on `kimi-k2.7-code` (recorded in its section above), so this later instrument works where the originals didn't.)

Shared harness plumbing (the gateway model, the `things` subprocess exec, the tool-call and wall-clock caps, the excluded-on-error wrapper) lives in `src/agent-runtime.ts`; a new eval's agent wires its own tools and run-state on top, the way `src/verify-agent.ts` does.

If a new model belongs in the broad sweep, add it to `cloudflareGatewayModelIds` in `src/agent-runtime.ts`. That doesn't make it run by default; `EVAL_FULL=1` is still required.
