// The CLI's help: the built-in flags it keeps, and the layout `--help`
// prints. effect/cli's built-ins include --wizard, which prompts for every
// flag of a command, and --log-level, which does nothing here since rotta
// doesn't log through Effect's logger; rotta keeps --help, --version and
// --completions, with shorter descriptions. The layout lists a command's
// subcommands by group, such as SET UP and PROJECTS, under the usage, and
// prints flags as `-h, --help`.
import { Effect, Layer, Option } from "effect";
import {
  CliConfig,
  CliOutput,
  Flag,
  GlobalFlag,
  type HelpDoc,
  TerminalCapabilities,
} from "effect/cli";
import { textStyle, type TextStyle } from "./output.ts";

/** The docs a person reads for more than help says. */
export const docsUrl = "https://github.com/michaeldwan/rotta/blob/main/docs/connect-agents.md";

const help = GlobalFlag.Action({
  flag: Flag.Boolean("help").pipe(
    Flag.withAlias("h"),
    Flag.withDescription("Show help"),
    Flag.withDefault(false),
  ),
  run: GlobalFlag.Help.run,
});

const version = GlobalFlag.Action({
  flag: Flag.Boolean("version").pipe(
    Flag.withAlias("v"),
    Flag.withDescription("Show the version"),
    Flag.withDefault(false),
  ),
  run: GlobalFlag.Version.run,
});

const completions = GlobalFlag.Action({
  flag: Flag.ChoiceWithValue("completions", [
    ["bash", "bash"],
    ["zsh", "zsh"],
    ["fish", "fish"],
    ["powershell", "powershell"],
    ["sh", "bash"],
    ["pwsh", "powershell"],
  ] as const).pipe(
    Flag.optional,
    Flag.withMetavar("<shell>"),
    Flag.withDescription("Print a shell completion script"),
  ),
  run: GlobalFlag.Completions.run,
});

/** The built-in flags rotta keeps: --help, --version and --completions. */
export const layerBuiltIns = CliConfig.layer({ builtIns: [help, version, completions] });

interface Row {
  readonly left: string;
  readonly right: string;
}

/**
 * Rows as two columns, the second starting after the widest first one, up
 * to `limit`; a wider first column puts the second on the next line.
 * `widest` lines up the second column across several tables.
 */
const table = (rows: ReadonlyArray<Row>, limit = 30, widest = rows): string => {
  const width = Math.min(Math.max(...widest.map((row) => row.left.length)), limit) + 3;
  return rows
    .map(({ left, right }) =>
      right === ""
        ? `  ${left}`
        : left.length + 3 > width
          ? `  ${left}\n  ${" ".repeat(width)}${right}`
          : `  ${left.padEnd(width)}${right}`,
    )
    .join("\n");
};

const flagRows = (flags: ReadonlyArray<HelpDoc.FlagDoc>): ReadonlyArray<Row> =>
  flags.map((flag) => {
    const short = flag.aliases.find((alias) => /^-[^-]/.test(alias));
    const value = flag.type === "boolean" ? "" : ` ${flag.type}`;
    return {
      left: `${short === undefined ? "    " : `${short}, `}--${flag.name}${value}`,
      right: Option.getOrElse(flag.description, () => ""),
    };
  });

const section = (style: TextStyle, title: string, body: string) => `${style.bold(title)}\n${body}`;

/**
 * Help for one command: its description; usage; arguments; its subcommands
 * by group; its flags; the global flags, as FLAGS at the top level; and
 * examples. The top level ends with where the docs are.
 */
export const formatHelp = (doc: HelpDoc.HelpDoc, style: TextStyle): string => {
  const path = doc.commandPath ?? [];
  const top = path.length <= 1;
  const sections: Array<string> = [];
  if (doc.description !== "") {
    sections.push(top ? `${path[0] ?? "rotta"} — ${doc.description}` : doc.description);
  }
  sections.push(section(style, "USAGE", `  ${doc.usage.replace(" <subcommand>", " <command>")}`));
  if (doc.args !== undefined && doc.args.length > 0) {
    const rows = doc.args.map((arg) => ({
      left: `<${arg.name}>${arg.variadic ? "..." : ""}`,
      right: Option.getOrElse(arg.description, () => ""),
    }));
    sections.push(section(style, "ARGUMENTS", table(rows)));
  }
  const groups = (doc.subcommands ?? []).map((group) => ({
    title: group.group ?? "COMMANDS",
    rows: group.commands.map((command) => ({
      left: command.name,
      right: command.shortDescription ?? command.description,
    })),
  }));
  const commands = groups.flatMap((group) => group.rows);
  for (const { title, rows } of groups) {
    sections.push(section(style, title, table(rows, 12, commands)));
  }
  const own = [...doc.flags, ...(doc.inheritedFlags ?? [])];
  const global = doc.globalFlags ?? [];
  const flags = flagRows([...own, ...global]);
  if (own.length > 0) {
    sections.push(section(style, "FLAGS", table(flagRows(own), 30, flags)));
  }
  if (global.length > 0) {
    const title = own.length > 0 ? "GLOBAL FLAGS" : "FLAGS";
    sections.push(section(style, title, table(flagRows(global), 30, flags)));
  }
  if (doc.examples !== undefined && doc.examples.length > 0) {
    // An example with a description starts a paragraph of its own.
    const lines = doc.examples.map((example, index) =>
      example.description === undefined
        ? `  ${example.command}`
        : `${index > 0 ? "\n" : ""}  ${style.dim(`# ${example.description}`)}\n  ${example.command}`,
    );
    sections.push(section(style, "EXAMPLES", lines.join("\n")));
  }
  if (top) sections.push(`Docs: ${docsUrl}`);
  return sections.join("\n\n");
};

/**
 * The help layout, colored when the terminal takes colors, and the version
 * as `rotta <version>`, without the default's `v` before a version that may
 * be `dev <commit> <time>`.
 */
export const layerFormatter = Layer.effect(
  CliOutput.Formatter,
  Effect.gen(function* () {
    const { canColor } = yield* TerminalCapabilities.TerminalCapabilities;
    const style = textStyle(canColor);
    return {
      ...CliOutput.defaultFormatter({ colors: canColor }),
      formatHelpDoc: (doc: HelpDoc.HelpDoc) => formatHelp(doc, style),
      formatVersion: (name: string, version: string) => `${name} ${version}`,
    };
  }),
);
