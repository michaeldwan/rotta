// cf provisions KV and preserves secrets. Bootstrap creates only a new,
// unreachable 503 Worker, so cf workers secrets update can set its secrets.
import { spawn } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isObject, loadSettings, settingsEnv, type Settings } from "./settings.ts";
import { cf } from "./cf.ts";

const rootDirectory = fileURLToPath(new URL("../../../", import.meta.url));
const cfBin = fileURLToPath(new URL("../../../node_modules/.bin/cf", import.meta.url));

export interface DeployOptions {
  readonly bootstrap: boolean;
  readonly dryRun: boolean;
}

export const parseDeployArgs = (args: ReadonlyArray<string>): DeployOptions => {
  if (
    args.some((flag) => !["--bootstrap", "--dry-run"].includes(flag)) ||
    new Set(args).size !== args.length
  ) {
    throw new Error("usage: worker-deploy [--bootstrap] [--dry-run]");
  }
  return { bootstrap: args.includes("--bootstrap"), dryRun: args.includes("--dry-run") };
};

type Search = (args: ReadonlyArray<string>) => Promise<unknown>;
type Run = (args: ReadonlyArray<string>, env: NodeJS.ProcessEnv) => Promise<void>;

/** Only validated deployment inputs survive from THINGS_* and auth bindings. */
export const deploymentEnv = (
  settings: Settings,
  inherited: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv => ({
  ...Object.fromEntries(
    Object.entries(inherited).filter(
      ([name]) =>
        !name.startsWith("THINGS_") &&
        ![
          "GITHUB_CLIENT_ID",
          "PEOPLE",
          "GITHUB_CLIENT_SECRET",
          "COOKIE_SECRET",
          "DEV_EMAIL",
          "SUMMARY_MODEL",
        ].includes(name),
    ),
  ),
  ...settingsEnv(settings),
});

const runCf: Run = (args, env) =>
  new Promise((resolve, reject) => {
    const child = spawn(cfBin, [...args], { cwd: rootDirectory, env, stdio: "inherit" });
    child.once("error", reject);
    child.once("exit", (code, signal) =>
      code === 0 ? resolve() : reject(new Error(`cf deploy failed: ${signal ?? code}`)),
    );
  });

export const deploy = async (
  options: DeployOptions,
  search: Search = cf,
  run: Run = runCf,
  settings: Settings = loadSettings(),
) => {
  if (options.bootstrap && !options.dryRun) {
    // Search returns partial name matches and paginates. Check the exact script
    // name on every page; malformed replies and account errors fail closed.
    for (let page = 1; ; page++) {
      const rows = await search([
        "workers",
        "scripts",
        "search",
        "--name",
        settings.name,
        "--per-page",
        "100",
        "--page",
        String(page),
      ]);
      if (
        !Array.isArray(rows) ||
        rows.some((row) => !isObject(row) || typeof row["script_name"] !== "string")
      ) {
        throw new Error("cf workers scripts search returned no script list");
      }
      if (rows.some((row) => row["script_name"] === settings.name)) {
        throw new Error(
          `refusing bootstrap: Worker ${settings.name} already exists; set its secrets, then deploy without --bootstrap`,
        );
      }
      if (rows.length < 100) break;
    }
  }
  await run(
    [
      "deploy",
      "--mode",
      options.bootstrap ? "bootstrap" : "deploy",
      ...(options.dryRun ? ["--dry-run"] : []),
    ],
    deploymentEnv(settings),
  );
};

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    await deploy(parseDeployArgs(process.argv.slice(2)));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
