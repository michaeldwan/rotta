// The rotta skills an agent without a rotta plugin gets: one SKILL.md each
// for planning, executing and triage, which load their procedure through the
// `prime` tool. They're pi's skills, whose names carry the `rotta-` prefix a
// plugin would otherwise give them.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

export interface Skill {
  /** The skill's directory name, such as `rotta-plan`. */
  readonly name: string;
  /** Its SKILL.md. */
  readonly content: string;
}

/** Where a rotta checkout keeps the skills, relative to its root. */
export const skillsPath = ["harness", "pi", "skills"] as const;

/** The skills in `dir`: each subdirectory's SKILL.md, by name. */
export const readSkills = (dir: string): ReadonlyArray<Skill> =>
  readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort()
    .map((name) => ({ name, content: readFileSync(join(dir, name, "SKILL.md"), "utf8") }));
