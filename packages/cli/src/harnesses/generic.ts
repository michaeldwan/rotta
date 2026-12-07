// The `generic` adapter, for an agent rotta has no adapter for. It can't
// register anything itself, so it prints the stdio MCP entry to add to the
// agent's configuration, and installs the skills into the directory the user
// names with `--skills-dir`.
import { Effect, FileSystem, Path } from "effect";
import { bundledSkills } from "../bundledSkills.ts";
import { readOrUndefined } from "../config.ts";
import { exists } from "../exists.ts";
import { runProgram } from "../runProgram.ts";
import { readSkills, skillsPath } from "../skills.ts";
import type { AdapterContext, HarnessAdapter, StepResult } from "./adapter.ts";

const name = "generic";

/** The skills to install: the CLI's own, or the checkout's. */
const skillsFrom = (context: AdapterContext) =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    return context.source.kind === "checkout"
      ? yield* readSkills(path.join(context.source.root, ...skillsPath))
      : yield* bundledSkills;
  });

const noDirectory: StepResult = {
  status: "skipped",
  detail:
    "no skills directory: pass --skills-dir <dir>, the directory your agent loads skills from, to install rotta-plan, rotta-execute and rotta-triage there",
  summary: "no skills installed: pass --skills-dir <dir> for them",
};

export const generic: HarnessAdapter = {
  name,
  title: "Other agent",
  next: { restart: "restart your agent", plan: "the rotta-plan skill or planning prompt" },
  onlyWhenNamed: true,
  detect: () => Effect.succeed({ installed: true, detail: "named" }),
  register: (context) => {
    const { command, args, env } = context.relay(name);
    return Effect.succeed({
      status: "manual",
      detail:
        "add `entry` to your agent's MCP configuration: a stdio server named rotta, which the agent starts in the session's directory. Replace `generic` after --harness with the agent's name to give it hooks of its own (harness.<name>.hooks in the config file).",
      summary: "add the MCP server below to your agent",
      entry: {
        mcpServers: {
          rotta: {
            type: "stdio",
            command,
            args,
            ...(Object.keys(env).length > 0 ? { env } : {}),
          },
        },
      },
    });
  },
  installSkills: (context) =>
    Effect.gen(function* () {
      if (context.skillsDir === undefined) return noDirectory;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = path.resolve(context.skillsDir);
      const skills = yield* skillsFrom(context);
      const written: Array<string> = [];
      for (const skill of skills) {
        const file = path.join(dir, skill.name, "SKILL.md");
        if ((yield* readOrUndefined(file)) === skill.content) continue;
        yield* fs.makeDirectory(path.join(dir, skill.name), { recursive: true });
        yield* fs.writeFileString(file, skill.content);
        written.push(skill.name);
      }
      const names = skills.map((skill) => skill.name).join(", ");
      return written.length > 0
        ? ({
            status: "changed",
            detail: `wrote ${written.join(", ")} in ${dir}`,
            summary: `installed ${written.join(", ")} in ${dir}`,
          } as const)
        : ({ status: "unchanged", detail: `${names} in ${dir} are current` } as const);
    }),
  remove: (context) =>
    Effect.gen(function* () {
      const registration =
        "remove the rotta server from your agent's MCP configuration, which setup didn't write";
      if (context.skillsDir === undefined) {
        return {
          status: "manual",
          detail: `${registration}; pass --skills-dir to remove the skills`,
        } satisfies StepResult;
      }
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = path.resolve(context.skillsDir);
      const removed: Array<string> = [];
      const kept: Array<string> = [];
      for (const skill of yield* skillsFrom(context)) {
        const skillDir = path.join(dir, skill.name);
        const file = path.join(skillDir, "SKILL.md");
        if (!(yield* exists(file))) continue;
        // Only a file setup would write: one edited, or another skill by the same name, stays.
        if ((yield* readOrUndefined(file)) !== skill.content) {
          kept.push(skill.name);
          continue;
        }
        yield* fs.remove(file);
        // The directory goes too when the skill was all it held. FileSystem
        // removes a directory only with everything in it, so rmdir, which
        // refuses one that isn't empty, takes it out.
        yield* runProgram("rmdir", [skillDir]).pipe(Effect.ignore);
        removed.push(skill.name);
      }
      const parts = [
        removed.length > 0 ? `removed ${removed.join(", ")} from ${dir}` : undefined,
        kept.length > 0
          ? `left ${kept.join(", ")} in ${dir}, which differ from this version's (edited, or another skill): remove them yourself if they're rotta's`
          : undefined,
      ].filter((part) => part !== undefined);
      return {
        status: "manual",
        detail: `${parts.length > 0 ? parts.join("; ") : `no rotta skills in ${dir}`}; ${registration}`,
      } satisfies StepResult;
    }),
};
