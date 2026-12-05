import { fileURLToPath } from "node:url";
import { readSkills, type Skill, skillsPath } from "./skills.ts";

/**
 * The skills this CLI was built with. From source they're read from the
 * checkout the CLI runs from; the package build (tsdown.config.ts) replaces
 * this module with their text.
 */
export const bundledSkills = (): ReadonlyArray<Skill> =>
  readSkills(fileURLToPath(new URL(`../../../${skillsPath.join("/")}`, import.meta.url)));
