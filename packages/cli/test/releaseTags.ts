// The tags every reader of release tags must agree on: src/buildVersion.ts,
// scripts/check-release-tag and scripts/release's count of a month's releases.
// For that count, scripts/release's test runs in January 2026, so the January
// tags here are a prerelease and a leading zero that beat its highest release.

/** Release tags, with the version each names and whether it's a prerelease. */
export const releaseTags: ReadonlyArray<{
  readonly tag: string;
  readonly version: string;
  readonly prerelease: boolean;
}> = [
  { tag: "v2026.10.1", version: "2026.10.1", prerelease: false },
  { tag: "v2026.1.0", version: "2026.1.0", prerelease: false },
  { tag: "v2026.12.10", version: "2026.12.10", prerelease: false },
  { tag: "v2026.1.11-rc.1", version: "2026.1.11-rc.1", prerelease: true },
  { tag: "v2026.10.0-rc.1", version: "2026.10.0-rc.1", prerelease: true },
  { tag: "v2026.10.3-beta-2.x", version: "2026.10.3-beta-2.x", prerelease: true },
];

/** Tags that aren't release tags. */
export const notReleaseTags: ReadonlyArray<string> = [
  "v1.2.3",
  "v26.10.1",
  "2026.10.1",
  "v2026.0.1",
  "v2026.13.1",
  "v2026.010.1",
  "v2026.10.01",
  "v2026.1.012",
  "v2026.10.1-",
  "v2026.10.1-rc_1",
  // Prerelease suffixes npm refuses: an empty identifier, and a numeric one
  // with a leading zero.
  "v2026.10.1-.rc",
  "v2026.10.1-rc.01",
  "nightly",
];
