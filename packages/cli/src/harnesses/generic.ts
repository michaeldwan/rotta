// The `generic` adapter, for an agent rotta has no adapter for. It can't
// register anything itself, so it prints the stdio MCP entry to add to the
// agent's configuration, and installs the skills into the directory the user
// names with `--skills-dir`.
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { bundledSkills } from "../bundledSkills.ts";
import { readSkills, type Skill, skillsPath } from "../skills.ts";
import type { AdapterContext, HarnessAdapter, StepResult } from "./adapter.ts";

const name = "generic";

/** The skills to install: the CLI's own, or the checkout's. */
const skillsFrom = (context: AdapterContext): ReadonlyArray<Skill> =>
  context.source.kind === "checkout"
    ? readSkills(join(context.source.root, ...skillsPath))
    : bundledSkills();

const noDirectory: StepResult = {
  status: "skipped",
  detail:
    "no skills directory: pass --skills-dir <dir>, the directory your agent loads skills from, to install rotta-plan, rotta-execute and rotta-triage there",
};

const readOrUndefined = (file: string): string | undefined => {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
};

export const generic: HarnessAdapter = {
  name,
  title: "any other agent",
  onlyWhenNamed: true,
  detect: () => ({ installed: true, detail: "named" }),
  register: async (context) => {
    const { command, args, env } = context.relay(name);
    return {
      status: "manual",
      detail:
        "add `entry` to your agent's MCP configuration: a stdio server named rotta, which the agent starts in the session's directory. Replace `generic` after --harness with the agent's name to give it hooks of its own (harness.<name>.hooks in the config file).",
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
    };
  },
  installSkills: async (context) => {
    if (context.skillsDir === undefined) return noDirectory;
    const dir = resolve(context.skillsDir);
    const skills = skillsFrom(context);
    const written: Array<string> = [];
    for (const skill of skills) {
      const file = join(dir, skill.name, "SKILL.md");
      if (readOrUndefined(file) === skill.content) continue;
      mkdirSync(join(dir, skill.name), { recursive: true });
      writeFileSync(file, skill.content);
      written.push(skill.name);
    }
    const names = skills.map((skill) => skill.name).join(", ");
    return written.length > 0
      ? { status: "changed", detail: `wrote ${written.join(", ")} in ${dir}` }
      : { status: "unchanged", detail: `${names} in ${dir} are current` };
  },
  remove: async (context) => {
    const registration =
      "remove the rotta server from your agent's MCP configuration, which setup didn't write";
    if (context.skillsDir === undefined) {
      return {
        status: "manual",
        detail: `${registration}; pass --skills-dir to remove the skills`,
      };
    }
    const dir = resolve(context.skillsDir);
    const removed: Array<string> = [];
    const kept: Array<string> = [];
    for (const skill of skillsFrom(context)) {
      const skillDir = join(dir, skill.name);
      const file = join(skillDir, "SKILL.md");
      if (!existsSync(file)) continue;
      // Only a file setup would write: one edited, or another skill by the same name, stays.
      if (readOrUndefined(file) !== skill.content) {
        kept.push(skill.name);
        continue;
      }
      rmSync(file);
      // The directory goes too when the skill was all it held.
      if (readdirSync(skillDir).length === 0) rmdirSync(skillDir);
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
    };
  },
};
