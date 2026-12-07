// The readable text each command prints for a person, made from the result
// it prints as JSON with --json (output.ts). Each function takes the result
// and a `TextStyle`, and returns the text without a final newline.
import type { DoctorCheck, DoctorReport } from "./doctor.ts";
import type { HarnessAdapter, StepResult } from "./harnesses/adapter.ts";
import { adapters as knownAdapters } from "./harnesses/index.ts";
import type { TextStyle } from "./output.ts";
import type { HarnessReport, SetupReport } from "./setup.ts";
import type { Check, StatusReport } from "./status.ts";
import type { PullResult, PushResult } from "./transfer.ts";
import type { Removed, UninstallReport } from "./uninstall.ts";

/** `text` with every line after the first indented by `indent` spaces. */
const hang = (text: string, indent: number): string =>
  text.replaceAll("\n", `\n${" ".repeat(indent)}`);

/** `text` with its first letter capitalized. */
const sentence = (text: string): string => text.charAt(0).toUpperCase() + text.slice(1);

// ---------------------------------------------------------------------------
// rotta setup and uninstall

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

/** One line, or more for a failure, per harness setup or uninstall looked at. */
const harnessLines = (
  report: Pick<SetupReport, "ok" | "harnesses"> & Partial<Pick<SetupReport, "sign_in">>,
  removing: boolean,
  style: TextStyle,
): string => {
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
  if (report.url.changed) {
    head.push(style.dim(`Saved ${report.url.value} as the server URL in ${report.config}`));
  }
  if (report.url.note !== undefined) head.push(`Note: ${report.url.note}`);
  const relay = report.relay;
  if (relay.not_recorded !== undefined) {
    head.push(`${style.bad("✗")} ${sentence(relay.not_recorded)}`);
  } else if (relay.changed) {
    head.push(
      style.dim(`Agents start the relay with ${[relay.command, ...(relay.args ?? [])].join(" ")}`),
    );
  }
  if (head.length > 0) sections.push(head.join("\n"));
  if (report.harnesses.length > 0) sections.push(harnessLines(report, false, style));
  sections.push(...entryBlocks(report));
  if (report.note !== undefined) sections.push(sentence(report.note));
  if (!report.ok) {
    sections.push("Fix the problems above, then run `rotta setup` again.");
  } else {
    const next = nextSteps(report, adapters);
    if (next !== undefined) sections.push(next);
  }
  return sections.join("\n\n");
};

/** What uninstall calls each thing it removed. */
const removedNames: Readonly<Record<Removed["what"], string>> = {
  config: "the config file",
  relay: "the relay command",
  "sign-ins": "the sign-ins",
  binary: "the rotta binary",
  link: "the link to the binary",
};

/**
 * `rotta uninstall`'s report for a person: a line per harness, the files it
 * removed, and the command that removes a CLI it left.
 */
export const uninstallText = (report: UninstallReport, style: TextStyle): string => {
  const sections: Array<string> = [];
  // "Took rotta out" is only true when a `remove` step removed something and none failed.
  const tookOut =
    report.ok &&
    report.harnesses.some((harness) => harness.steps?.["remove"]?.status === "changed");
  const head = !tookOut
    ? "Agents:"
    : report.scope === "agents"
      ? "Took rotta out of these agents. The config file, sign-ins and binary stay:"
      : "Took rotta out of this machine's agents:";
  if (report.harnesses.length > 0) {
    sections.push(`${head}\n\n${harnessLines(report, true, style)}`);
  }
  if (report.note !== undefined) sections.push(sentence(`${report.note}.`));
  if (report.removed !== undefined) {
    const width = Math.max(...Object.values(removedNames).map((name) => name.length)) + 2;
    sections.push(
      report.removed.length === 0
        ? "No config file, sign-ins or binary to remove."
        : [
            "Removed:",
            ...report.removed.map(
              (each) => `  ${removedNames[each.what].padEnd(width)}${style.dim(each.path)}`,
            ),
          ].join("\n"),
    );
  }
  const left = report.cli_left;
  if (left !== undefined) {
    const from =
      left.installed_by === undefined
        ? `The rotta CLI at ${left.path} isn't one setup installed, so it's left.`
        : `The rotta CLI that ${left.installed_by} installed is left, at ${left.path}.`;
    sections.push(`${from} Remove it with:\n\n  ${left.command}`);
  }
  if (!report.ok) sections.push("Fix the problems above, then run `rotta uninstall` again.");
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

/** A check's mark: ✓, ✗ for a problem, ? when it couldn't be checked, – for nothing to check. */
const markOf = (check: Check, style: TextStyle): string =>
  ({ ok: style.good("✓"), problem: style.bad("✗"), unknown: "?", none: style.dim("–") })[
    check.status
  ];

/** A row of checks: its title, the check, and what its line says. */
type CheckRow = readonly [title: string, check: Check, text: string];

/**
 * Each group of rows as lines, marked, with a problem's fix under it, the
 * text lined up across groups; the groups apart. `fixOf` says what a
 * problem's fix line says, by default its `fix`.
 */
const checkLines = (
  groups: ReadonlyArray<ReadonlyArray<CheckRow>>,
  style: TextStyle,
  fixOf: (check: Check) => string | undefined = (check) => check.fix,
): string => {
  const width = Math.max(...groups.flat().map(([title]) => title.length)) + 2;
  return groups
    .filter((rows) => rows.length > 0)
    .map((rows) =>
      rows
        .map(([title, check, text]) => {
          const fix = check.status === "problem" ? fixOf(check) : undefined;
          const below = fix === undefined ? "" : `\nFix: ${fix}`;
          return `${markOf(check, style)} ${title.padEnd(width)}${hang(`${text}${below}`, width + 2)}`;
        })
        .join("\n"),
    )
    .join("\n\n");
};

/** The CLI's version and the config file, as status and doctor start. */
const header = (
  cli: StatusReport["cli"],
  config: StatusReport["config"],
  style: TextStyle,
): string =>
  [
    `rotta ${cli.version}`,
    style.dim(
      `Config: ${config.file}${config.exists ? "" : " (none yet)"}${config.error === undefined ? "" : ` (${config.error})`}`,
    ),
  ].join("\n");

/** What an agent's integration line says: its version, or that the agent isn't installed. */
const integrationLine = (check: Check, style: TextStyle): string =>
  check.status === "none" ? style.dim("not installed") : check.detail;

/**
 * `rotta status` for a person: the CLI's version and config file, then a
 * line per check, marked ✓, ✗ with the fix below, ? when it couldn't be
 * checked, or – for an agent that isn't installed.
 */
export const statusText = (report: StatusReport, style: TextStyle): string => {
  const project = report.project;
  const connection: ReadonlyArray<CheckRow> = [
    ["Server", report.server, serverLine(report.server)],
    ["Sign-in", report.sign_in, signInLine(report.sign_in)],
    [
      "Project",
      project,
      project.name === undefined ? project.detail : `${project.name}, ${project.detail}`,
    ],
    ["Relay", report.relay, report.relay.detail],
  ];
  const agents = report.integrations.map((check): CheckRow => [
    check.title,
    check,
    integrationLine(check, style),
  ]);
  return [header(report.cli, report.config, style), checkLines([connection, agents], style)].join(
    "\n\n",
  );
};

// ---------------------------------------------------------------------------
// rotta doctor

/** What a doctor check's line says after its title. */
const doctorLine = (check: DoctorCheck, style: TextStyle): string => {
  switch (check.name) {
    case "server":
      return serverLine(check as unknown as StatusReport["server"]);
    case "sign_in":
      return signInLine(check as unknown as StatusReport["sign_in"]);
    case "project":
      return typeof check["project"] === "string"
        ? `${check["project"]}, ${check.detail}`
        : check.detail;
    default:
      return check.group === "agents" ? integrationLine(check, style) : check.detail;
  }
};

const plural = (count: number, word: string): string => `${count} ${word}${count === 1 ? "" : "s"}`;

/** One line per fix doctor tried: what it did, why it failed, or that the person said no. */
const fixLines = (fixes: DoctorReport["fixes"], style: TextStyle): string => {
  const width = Math.max(...fixes.map((fix) => fix.title.length)) + 2;
  return fixes
    .map((fix) => {
      const [mark, text] =
        fix.status === "fixed"
          ? [style.good("✓"), fix.detail ?? fix.repair]
          : fix.status === "failed"
            ? [style.bad("✗"), `couldn't ${fix.repair}: ${fix.detail ?? "it failed"}`]
            : [style.dim("–"), `not fixed: you said no to ${fix.repair}`];
      return `${mark} ${fix.title.padEnd(width)}${hang(text, width + 2)}`;
    })
    .join("\n");
};

/**
 * `rotta doctor` for a person: the CLI's version and config file; a line
 * per check, by group, with a problem's fix under it, marked as one doctor
 * can make; the fixes it tried; and what's left to do.
 */
export const doctorText = (report: DoctorReport, style: TextStyle): string => {
  const rows = (group: DoctorCheck["group"]) =>
    report.checks
      .filter((check) => check.group === group)
      .map((check): CheckRow => [check.title, check, doctorLine(check, style)]);
  const fixOf = (check: Check): string | undefined => {
    const repair = (check as DoctorCheck).repair;
    return repair === undefined ? check.fix : `${repair} (\`rotta doctor --fix\` does this)`;
  };
  const sections = [
    header(report.cli, report.config, style),
    checkLines([rows("connection"), rows("machine"), rows("agents")], style, fixOf),
  ];
  if (report.fixes.length > 0) sections.push(`Fixes:\n${fixLines(report.fixes, style)}`);
  const problems = report.checks.filter((check) => check.status === "problem");
  const repairable = problems.filter((check) => check.repair !== undefined).length;
  const left = report.fixes.length > 0 ? " left" : "";
  const count = `${sentence(plural(problems.length, "problem"))}${left}`;
  if (problems.length === 0) {
    sections.push(left === "" ? "No problems found." : "No problems left.");
  } else if (repairable > 0) {
    const which =
      repairable === problems.length
        ? problems.length === 1
          ? "it"
          : "them"
        : `${repairable} of them; fix the others by hand`;
    sections.push(`${count}. \`rotta doctor --fix\` fixes ${which}.`);
  } else {
    sections.push(
      `${count}: fix ${problems.length === 1 ? "it" : "them"} by hand, then run \`rotta doctor\` again.`,
    );
  }
  return sections.join("\n\n");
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
