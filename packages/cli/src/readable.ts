// The readable text each command prints for a person, made from the result
// it prints as JSON with --json (output.ts). Each function takes the result
// and a `TextStyle`, and returns the text without a final newline.
import type { HarnessAdapter, StepResult } from "./harnesses/adapter.ts";
import { adapters as knownAdapters } from "./harnesses/index.ts";
import type { TextStyle } from "./output.ts";
import type { HarnessReport, SetupReport } from "./setup.ts";
import type { Check, StatusReport } from "./status.ts";
import type { PullResult, PushResult } from "./transfer.ts";

/** `text` with every line after the first indented by `indent` spaces. */
const hang = (text: string, indent: number): string =>
  text.replaceAll("\n", `\n${" ".repeat(indent)}`);

/** `text` with its first letter capitalized. */
const sentence = (text: string): string => text.charAt(0).toUpperCase() + text.slice(1);

// ---------------------------------------------------------------------------
// rotta setup

/** The step that checks an integration's version, which a line mentions only when it failed. */
const versionStep = "version";

/** What a step that changed something did, when it doesn't say in a few words itself. */
const changedSummary: Readonly<Record<string, string>> = {
  register: "registered the relay",
  skills: "installed the skills",
  remove: "removed rotta",
};

/** The steps of `harness` that failed, in order. */
const failedSteps = (harness: HarnessReport): ReadonlyArray<StepResult> =>
  Object.values(harness.steps ?? {}).filter((step) => step.status === "failed");

/** What one harness's line says after its name, for a harness setup ran. */
const harnessSummary = (harness: HarnessReport, removing: boolean): string => {
  const parts: Array<string> = [];
  for (const [name, step] of Object.entries(harness.steps ?? {})) {
    if (name === versionStep || step.status === "unchanged" || step.status === "failed") continue;
    if (step.status === "changed") parts.push(step.summary ?? changedSummary[name] ?? "changed");
    else if (step.summary !== undefined) parts.push(step.summary);
    else if (step.status === "manual") parts.push(step.detail);
  }
  if (parts.length > 0) return parts.join(", ");
  if (removing) return "nothing to remove";
  const installed = harness.version?.installed;
  return installed === undefined ? "up to date" : `up to date (${installed})`;
};

/** A failed step's detail, and its fix on the next line. */
const failure = (step: StepResult): string =>
  step.fix === undefined ? step.detail : `${step.detail}\nFix: ${step.fix}`;

/** One line, or more for a failure, per harness setup looked at. */
const harnessLines = (report: SetupReport, removing: boolean, style: TextStyle): string => {
  // A harness named but not installed fails a setup; one it looked for and
  // didn't find doesn't. When nothing else failed, that's why it did.
  const missingFailed =
    !report.ok &&
    report.sign_in?.status !== "failed" &&
    report.harnesses.every((harness) => failedSteps(harness).length === 0);
  const width = Math.max(...report.harnesses.map((harness) => harness.title.length)) + 2;
  return report.harnesses
    .map((harness) => {
      const title = harness.title.padEnd(width);
      if (harness.steps === undefined) {
        const mark = missingFailed ? style.bad("✗") : style.dim("–");
        return `${mark} ${title}${style.dim("not installed")}`;
      }
      const failed = failedSteps(harness);
      if (failed.length > 0) {
        return `${style.bad("✗")} ${title}${hang(failed.map(failure).join("\n"), width + 2)}`;
      }
      return `${style.good("✓")} ${title}${harnessSummary(harness, removing)}`;
    })
    .join("\n");
};

/** The entries the report asks a person to add to an agent's configuration by hand. */
const entryBlocks = (report: SetupReport): ReadonlyArray<string> =>
  report.harnesses.flatMap((harness) =>
    Object.values(harness.steps ?? {})
      .filter((step) => step.status === "manual" && step.entry !== undefined)
      .map((step) =>
        [
          "Add this MCP server to your agent's configuration. The agent starts it in each session's directory:",
          "",
          `  ${hang(JSON.stringify(step.entry, null, 2), 2)}`,
          "",
          "To give the agent hooks of its own (harness.<name>.hooks in the config file), replace `generic` after --harness with its name.",
        ].join("\n"),
      ),
  );

/** "a", "a and b", or "a, b and c", with `and` or another word. */
const list = (items: ReadonlyArray<string>, word = "and"): string =>
  items.length <= 1 ? (items[0] ?? "") : `${items.slice(0, -1).join(", ")} ${word} ${items.at(-1)}`;

/** What to do after a setup that worked: start new sessions where it changed something, then plan. */
const nextSteps = (
  report: SetupReport,
  adapters: ReadonlyArray<HarnessAdapter>,
): string | undefined => {
  const ran = report.harnesses.flatMap((harness) => {
    const next = adapters.find((adapter) => adapter.name === harness.name)?.next;
    if (harness.steps === undefined || next === undefined) return [];
    // A step left to the person, such as adding an MCP entry, changes the agent too.
    const changed = Object.values(harness.steps).some(
      (step) => step.status === "changed" || step.status === "manual",
    );
    const where = harness.name === "generic" ? "your agent" : harness.title;
    return [{ ...next, changed, where }];
  });
  if (ran.length === 0) return undefined;
  const restarts = ran.filter((harness) => harness.changed).map((harness) => harness.restart);
  if (ran.length === 1) {
    const plan = `run ${ran[0]!.plan} in a repo`;
    return restarts.length === 0 ? `Next: ${plan}.` : `Next: ${restarts[0]}, then ${plan}.`;
  }
  const plans = `in a repo, run ${list(
    ran.map((harness) => `${harness.plan} in ${harness.where}`),
    "or",
  )}`;
  return restarts.length === 0 ? `Next: ${plans}.` : `Next: ${list(restarts)}. Then, ${plans}.`;
};

/**
 * `rotta setup`'s report for a person: the server and sign-in, a line per
 * harness with a failure's detail and fix in place of its ✓, an MCP entry
 * to add by hand for `generic`, and what to do next.
 */
export const setupText = (
  report: SetupReport,
  style: TextStyle,
  adapters: ReadonlyArray<HarnessAdapter> = knownAdapters,
): string => {
  const removing = report.url === undefined;
  const sections: Array<string> = [];
  const head: Array<string> = [];
  const signIn = report.sign_in;
  if (signIn !== undefined) {
    if (signIn.status === "failed") {
      head.push(
        `${style.bad("✗")} Couldn't sign in to ${signIn.server}: ${signIn.reason}\n  Fix: ${signIn.fix}`,
      );
    } else {
      const how = {
        not_needed: " (no sign-in needed on loopback)",
        signed_in: ", signed in",
        new: ", signed in just now",
      }[signIn.status];
      head.push(`Connected to ${signIn.server}${how}`);
    }
  }
  if (report.url?.changed === true) {
    head.push(style.dim(`Saved ${report.url.value} as the server URL in ${report.config}`));
  }
  if (report.url?.note !== undefined) head.push(`Note: ${report.url.note}`);
  const relay = report.relay;
  if (relay?.not_recorded !== undefined) {
    head.push(`${style.bad("✗")} ${sentence(relay.not_recorded)}`);
  } else if (relay?.changed === true) {
    head.push(
      style.dim(`Agents start the relay with ${[relay.command, ...(relay.args ?? [])].join(" ")}`),
    );
  }
  if (removing) head.push("Took rotta out of these agents. The config file and sign-in stay:");
  if (head.length > 0) sections.push(head.join("\n"));
  if (report.harnesses.length > 0) sections.push(harnessLines(report, removing, style));
  sections.push(...entryBlocks(report));
  if (report.note !== undefined) sections.push(sentence(report.note));
  if (!report.ok) {
    sections.push("Fix the problems above, then run `rotta setup` again.");
  } else if (!removing) {
    const next = nextSteps(report, adapters);
    if (next !== undefined) sections.push(next);
  }
  return sections.join("\n\n");
};

// ---------------------------------------------------------------------------
// rotta status

/** A time as a person reads it: to the second, in UTC. */
const time = (iso: string): string => iso.replace(/\.\d+Z$/, "Z").replace("T", " ");

/** What the sign-in line says after its mark. */
const signInLine = (check: StatusReport["sign_in"]): string => {
  const as = check.user === undefined ? "" : ` as ${check.user}`;
  if (check.needed === false)
    return `none needed on loopback${as === "" ? "" : `; you're ${check.user}`}`;
  if (check.status !== "ok") return check.detail;
  const expiry =
    check.expires_at === undefined
      ? ""
      : check.renews === true
        ? `; the relay renews it after ${time(check.expires_at)}`
        : `; it expires at ${time(check.expires_at)}, then run \`rotta login\``;
  return `signed in${as}${expiry}`;
};

/** What the server line says after its mark. */
const serverLine = (check: StatusReport["server"]): string => {
  if (check.url === undefined) return check.detail;
  const from =
    check.source === "ROTTA_MCP_URL"
      ? " (from ROTTA_MCP_URL)"
      : check.source === "paths"
        ? ` (from the config file's rule for ${check.path})`
        : "";
  if (check.status !== "ok") return `${check.url}${from}: ${check.detail}`;
  if (check.version === undefined) return `${check.url}${from}, ${check.detail}`;
  return `${check.url}${from}, version ${check.version}`;
};

/**
 * `rotta status` for a person: the CLI's version and config file, then a
 * line per check, marked ✓, ✗ with the fix below, ? when it couldn't be
 * checked, or – for an agent that isn't installed.
 */
export const statusText = (report: StatusReport, style: TextStyle): string => {
  const mark = (check: Check): string =>
    ({ ok: style.good("✓"), problem: style.bad("✗"), unknown: "?", none: style.dim("–") })[
      check.status
    ];
  const project = report.project;
  const connection: ReadonlyArray<readonly [string, Check, string]> = [
    ["Server", report.server, serverLine(report.server)],
    ["Sign-in", report.sign_in, signInLine(report.sign_in)],
    [
      "Project",
      project,
      project.name === undefined ? project.detail : `${project.name}, ${project.detail}`,
    ],
    ["Relay", report.relay, report.relay.detail],
  ];
  const agents = report.integrations.map(
    (check) =>
      [
        check.title,
        check,
        check.status === "none" ? style.dim("not installed") : check.detail,
      ] as const,
  );
  const width = Math.max(...[...connection, ...agents].map(([title]) => title.length)) + 2;
  const lines = (rows: ReadonlyArray<readonly [string, Check, string]>) =>
    rows
      .map(([title, check, text]) => {
        const fix =
          check.status === "problem" && check.fix !== undefined ? `\nFix: ${check.fix}` : "";
        return `${mark(check)} ${title.padEnd(width)}${hang(`${text}${fix}`, width + 2)}`;
      })
      .join("\n");
  const config = report.config;
  const head = [
    `rotta ${report.cli.version}`,
    style.dim(
      `Config: ${config.file}${config.exists ? "" : " (none yet)"}${config.error === undefined ? "" : ` (${config.error})`}`,
    ),
  ];
  return [head.join("\n"), lines(connection), ...(agents.length > 0 ? [lines(agents)] : [])].join(
    "\n\n",
  );
};

// ---------------------------------------------------------------------------
// rotta config, login and logout

/** What `rotta config set` and `unset` print. */
export interface ConfigChange {
  readonly file: string;
  readonly at: string;
  readonly value?: string;
  readonly changed: boolean;
}

export const configText = (change: ConfigChange): string => {
  if (change.value !== undefined) {
    return change.changed
      ? `Set ${change.at} to ${JSON.stringify(change.value)} in ${change.file}`
      : `${change.at} is already ${JSON.stringify(change.value)} in ${change.file}`;
  }
  return change.changed
    ? `Removed ${change.at} from ${change.file}`
    : `${change.file} has no ${change.at} to remove`;
};

/** What `rotta login` prints. */
export type LoginResult =
  | { readonly server: string; readonly signed_in: false; readonly reason: string }
  | {
      readonly server: string;
      readonly signed_in: true;
      readonly file: string;
      readonly expires_at?: string;
      readonly refreshable: boolean;
    };

export const loginText = (result: LoginResult): string => {
  if (!result.signed_in) return `No sign-in needed for ${result.server} (${result.reason})`;
  const lasts =
    result.expires_at === undefined
      ? ""
      : result.refreshable
        ? `. The relay renews it before ${result.expires_at}`
        : `. It expires at ${result.expires_at}; run \`rotta login\` again then`;
  return `Signed in to ${result.server}${lasts}.\nSaved in ${result.file}`;
};

/** What `rotta logout` prints. */
export interface LogoutResult {
  readonly server: string;
  readonly removed: boolean;
}

export const logoutText = (result: LogoutResult): string =>
  result.removed
    ? `Forgot the sign-in for ${result.server}`
    : `No sign-in stored for ${result.server}`;

// ---------------------------------------------------------------------------
// rotta push and pull

/** How many rows each table took, leaving out the empty ones. */
const rowCounts = (rows: Readonly<Record<string, number>>): string => {
  const counts = Object.entries(rows)
    .filter(([, count]) => count > 0)
    .map(([table, count]) => `${table} ${count}`);
  return counts.length > 0 ? `Rows: ${counts.join(", ")}` : "No rows";
};

export const pushText = (result: PushResult): string =>
  [
    `Pushed ${result.from ?? result.snapshot} to ${result.server}${result.from === result.project ? "" : ` as ${result.project}`}`,
    rowCounts(result.rows),
    ...(result.from === undefined ? [] : [`Sent the backup ${result.snapshot}`]),
    ...(result.saved === undefined
      ? []
      : [
          `Saved the rows it replaced in ${result.saved}. To put them back, push that file with --snapshot and --replace`,
        ]),
  ].join("\n");

export const pullText = (result: PullResult): string =>
  [
    `Pulled ${result.from} from ${result.server} into ${result.created ? "the new" : "the"} local project ${result.project}, ${result.database}`,
    rowCounts(result.rows),
    ...(result.saved === undefined ? [] : [`Saved the rows it replaced in ${result.saved}`]),
  ].join("\n");
