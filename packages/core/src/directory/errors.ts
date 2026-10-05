import { Data } from "effect";

// The directory operations' refusals.

/**
 * A project name or alias that breaks the project name rule
 * (`projectNameError`), an empty user name, or a project rename that changes
 * more than case.
 */
export class InvalidNameError extends Data.TaggedError("InvalidNameError")<{
  readonly kind: "project" | "alias" | "user";
  readonly name: string;
  /** Why the name isn't usable. */
  readonly reason: string;
}> {
  override get message() {
    return this.reason;
  }
}

/** A project name or alias already taken by a project's name or an alias, ignoring case. */
export class NameTakenError extends Data.TaggedError("NameTakenError")<{
  /** The name asked for. */
  readonly name: string;
  /** The name that holds it, as stored. */
  readonly taken: string;
  /** Whether `taken` is a project's name or an alias. */
  readonly kind: "project" | "alias";
  /** The project `taken` names. */
  readonly project: string;
}> {
  override get message() {
    const holder =
      this.kind === "project"
        ? `project ${JSON.stringify(this.taken)}`
        : `${JSON.stringify(this.taken)}, an alias of project ${JSON.stringify(this.project)}`;
    return this.taken === this.name
      ? `${JSON.stringify(this.name)} is taken by ${holder}`
      : `${JSON.stringify(this.name)} differs only in case from ${holder}`;
  }
}

/** No project has this name or alias. */
export class ProjectNotFoundError extends Data.TaggedError("ProjectNotFoundError")<{
  readonly name: string;
}> {
  override get message() {
    return `no project or alias ${JSON.stringify(this.name)}`;
  }
}

/** No alias has this name. */
export class AliasNotFoundError extends Data.TaggedError("AliasNotFoundError")<{
  readonly alias: string;
}> {
  override get message() {
    return `no alias ${JSON.stringify(this.alias)}`;
  }
}
