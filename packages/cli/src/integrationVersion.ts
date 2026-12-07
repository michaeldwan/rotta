// Whether a harness's rotta integration is on this CLI's version. Every
// integration reads the relay record setup writes, so an integration on
// another release may not be able to read this CLI's: `rotta setup` keeps the
// record it found until they match. The adapters read the installed versions
// (`HarnessAdapter.installedVersion`); this compares them.
import { Effect } from "effect";
import type {
  AdapterContext,
  AdapterServices,
  HarnessAdapter,
  InstalledVersion,
  IntegrationSource,
  StepResult,
} from "./harnesses/adapter.ts";
import { packedVersion } from "./packed.ts";

/**
 * The version an integration should be on: this CLI's release, or none,
 * with why, for a CLI that isn't a release build or integrations from a
 * checkout.
 */
export type ExpectedVersion =
  | { readonly kind: "release"; readonly version: string }
  | { readonly kind: "unchecked"; readonly reason: string };

/**
 * What integrations installed from `source` should be on: the CLI's
 * `release`, by default the version a packed CLI was built as. A CLI run
 * from source has no release, and a checkout's integrations are loaded from
 * the checkout as they are, so neither is compared.
 */
export const expectedVersion = (
  source: IntegrationSource,
  release: string | undefined = packedVersion,
): ExpectedVersion => {
  if (source.kind === "checkout") {
    return {
      kind: "unchecked",
      reason: "it's loaded from the checkout --from names, so it isn't compared with this CLI",
    };
  }
  if (release === undefined) {
    return {
      kind: "unchecked",
      reason: "this CLI isn't a release build, so there's no release to compare it with",
    };
  }
  return { kind: "release", version: release };
};

const releaseVersion = /^(\d+)\.(\d+)\.(\d+)(?:-(.+))?$/;

const numeric = /^\d+$/;

/**
 * Orders two prerelease suffixes as SemVer does: identifier by identifier,
 * numbers by value and below words, and a shorter list first when it's the
 * start of the longer one.
 */
const comparePrerelease = (a: string, b: string): number => {
  const [left, right] = [a.split("."), b.split(".")];
  for (let index = 0; index < Math.min(left.length, right.length); index++) {
    const [one, two] = [left[index]!, right[index]!];
    if (one === two) continue;
    const [oneNumber, twoNumber] = [numeric.test(one), numeric.test(two)];
    if (oneNumber && twoNumber) {
      // As BigInts, since an identifier can be past what a Number holds exactly.
      const difference = BigInt(one) - BigInt(two);
      if (difference === 0n) continue;
      return difference < 0n ? -1 : 1;
    }
    if (oneNumber !== twoNumber) return oneNumber ? -1 : 1;
    return one < two ? -1 : 1;
  }
  return left.length - right.length;
};

/**
 * Orders two release versions, `YYYY.M.N` with an optional `-suffix`: below
 * zero when `a` is older, above when newer, 0 when they're the same. A
 * prerelease is older than its release. Undefined when either isn't a
 * release version.
 */
export const compareVersions = (a: string, b: string): number | undefined => {
  const left = releaseVersion.exec(a);
  const right = releaseVersion.exec(b);
  if (left === null || right === null) return undefined;
  for (const part of [1, 2, 3]) {
    const difference = Number(left[part]) - Number(right[part]);
    if (difference !== 0) return difference;
  }
  const [one, two] = [left[4], right[4]];
  if (one === two) return 0;
  if (one === undefined) return 1;
  if (two === undefined) return -1;
  return comparePrerelease(one, two);
};

/** An integration's installed version, what it should be, and the step that reports them. */
export interface VersionCheck {
  /** The installed version, when one could be read. */
  readonly installed?: string;
  /** This CLI's release, when the installed version is compared with it. */
  readonly expected?: string;
  /**
   * `unchanged` when the versions match, `skipped` when they aren't
   * compared, and `failed` when they differ or can't be read, with the fix
   * when it's known.
   */
  readonly step: StepResult;
}

/**
 * Compares `installed`, the version of `adapter`'s integration that's
 * installed, none when it isn't, with `expected`.
 */
export const compareInstalled = (
  adapter: Pick<HarnessAdapter, "title">,
  installed: InstalledVersion | undefined,
  expected: ExpectedVersion,
): VersionCheck => {
  if (installed === undefined) {
    const detail = `no rotta integration for ${adapter.title} is installed`;
    return expected.kind === "release"
      ? {
          expected: expected.version,
          step: { status: "failed", detail, fix: "run `rotta setup` again" },
        }
      : { step: { status: "skipped", detail: `${detail}; ${expected.reason}` } };
  }
  const { integration, version } = installed;
  if (expected.kind === "unchecked") {
    return {
      installed: version,
      step: {
        status: "skipped",
        detail: `${integration} ${version} is installed; ${expected.reason}`,
      },
    };
  }
  if (version === expected.version) {
    return {
      installed: version,
      expected: expected.version,
      step: { status: "unchanged", detail: `${integration} ${version} matches this CLI` },
    };
  }
  const order = compareVersions(version, expected.version);
  const fix =
    order === undefined
      ? `install the rotta CLI and ${integration} from one release, then run \`rotta setup\` again`
      : order > 0
        ? `upgrade the rotta CLI to ${version}, then run \`rotta setup\` again`
        : installed.updateFix(expected.version);
  return {
    installed: version,
    expected: expected.version,
    step: {
      status: "failed",
      detail: `${integration} is ${version}, and this CLI is ${expected.version}`,
      fix,
    },
  };
};

/** The check of a version that couldn't be read, for `error`. */
export const unreadableVersion = (
  error: { readonly message: string },
  expected: ExpectedVersion,
): VersionCheck => ({
  ...(expected.kind === "release" ? { expected: expected.version } : {}),
  step: {
    status: expected.kind === "release" ? "failed" : "skipped",
    detail: `couldn't read the installed version: ${error.message}`,
  },
});

/**
 * Reads the installed version of `adapter`'s integration and compares it
 * with `expected`. Undefined for an adapter with no integration to check.
 */
export const checkVersion = (
  adapter: HarnessAdapter,
  context: AdapterContext,
  expected: ExpectedVersion,
): Effect.Effect<VersionCheck | undefined, never, AdapterServices> => {
  const read = adapter.installedVersion;
  if (read === undefined) return Effect.succeed(undefined);
  return read(context).pipe(
    Effect.map((installed) => compareInstalled(adapter, installed, expected)),
    Effect.catch((error) => Effect.succeed(unreadableVersion(error, expected))),
  );
};
