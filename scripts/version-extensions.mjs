import { readFileSync, writeFileSync } from "node:fs";

const paths = [
  "harness/claude-code/.claude-plugin/plugin.json",
  "harness/codex/.codex-plugin/plugin.json",
  "harness/pi/package.json",
];
const versionLine = /^  "version": "[^"]*"/m;
const manifests = paths.map((path) => {
  const file = new URL(`../${path}`, import.meta.url);
  const text = readFileSync(file, "utf8");
  const version = JSON.parse(text).version;
  if (!/^\d{4}\.(?:[1-9]|1[0-2])\.[1-9]\d*$/.test(version) || !versionLine.test(text)) {
    throw new Error(`${path}: expected a YYYY.M.N extension version`);
  }
  return { file, path, text, version };
});

const now = new Date();
let year = now.getUTCFullYear();
let month = now.getUTCMonth() + 1;
let revision = 0;
for (const manifest of manifests) {
  const [existingYear, existingMonth, existingRevision] = manifest.version.split(".").map(Number);
  if (existingYear > year || (existingYear === year && existingMonth > month)) {
    year = existingYear;
    month = existingMonth;
    revision = existingRevision;
  } else if (existingYear === year && existingMonth === month) {
    revision = Math.max(revision, existingRevision);
  }
}

const version = `${year}.${month}.${revision + 1}`;
const updates = manifests.map(({ file, path, text }) => {
  const next = text.replace(versionLine, `  "version": "${version}"`);
  if (JSON.parse(next).version !== version) {
    throw new Error(`${path}: expected the version line to be at the top level`);
  }
  return { file, next };
});
for (const { file, next } of updates) writeFileSync(file, next);
console.log(`Extension version ${version}. Review and commit the three manifest changes.`);
