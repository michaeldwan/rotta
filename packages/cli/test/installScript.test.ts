// install.sh, run with sh in a scratch home with only /usr/bin and /bin on
// PATH, against releases served from a local HTTP server through
// ROTTA_RELEASES_URL. Each release holds a stand-in binary for every platform,
// which prints the release's version, and their SHA256SUMS.
import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, readlink, rm, stat, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { assert, describe, it } from "vitest";
import { binaryName, platforms } from "../../../scripts/platforms.ts";
import { scratchHome } from "./home.ts";
import { onCleanup, runProgram, tempDir } from "./processes.ts";

const script = fileURLToPath(new URL("../../../install.sh", import.meta.url));

/** Serves `dir` over HTTP on loopback until the test ends, returning its URL. */
const serve = async (dir: string): Promise<string> => {
  const server = createServer((request, response) => {
    const path = decodeURIComponent(new URL(request.url ?? "/", "http://localhost").pathname);
    readFile(join(dir, path)).then(
      (body) => response.writeHead(200).end(body),
      () => response.writeHead(404).end(),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  onCleanup(() => new Promise<void>((resolve) => server.close(() => resolve())));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
};

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

/**
 * Writes `version`'s release to `releases`, laid out as GitHub serves it, and
 * as the latest release when `latest`. `change` can alter a binary after its
 * checksum is taken, or the checksums.
 */
const release = async (
  releases: string,
  version: string,
  options: {
    readonly latest?: boolean;
    readonly change?: (files: Map<string, string>) => void;
  } = {},
) => {
  const files = new Map<string, string>();
  for (const platform of platforms) {
    files.set(binaryName(platform), `#!/bin/sh\necho "rotta ${version}"\n`);
  }
  files.set("SHA256SUMS", [...files].map(([name, text]) => `${sha256(text)}  ${name}\n`).join(""));
  options.change?.(files);
  const dirs = [join(releases, "download", `v${version}`)];
  if (options.latest) dirs.push(join(releases, "latest", "download"));
  for (const dir of dirs) {
    await mkdir(dir, { recursive: true });
    for (const [name, text] of files) await writeFile(join(dir, name), text);
  }
};

/**
 * A scratch home, a releases server, and install.sh run in them, with
 * XDG_DATA_HOME outside ~/.local/share.
 */
const setUp = async () => {
  const s = await scratchHome();
  const releases = await tempDir("rotta-releases-");
  const url = await serve(releases);
  const data = join(s.home, "data");
  const target = join(data, "rotta", "bin", "rotta");
  const link = join(s.home, ".local", "bin", "rotta");
  const install = (env: Record<string, string> = {}) =>
    runProgram("/bin/sh", [script], {
      cwd: s.home,
      env: {
        ...s.env,
        PATH: "/usr/bin:/bin",
        XDG_DATA_HOME: data,
        ROTTA_RELEASES_URL: url,
        ...env,
      },
    });
  const installed = async () => (await runProgram(link, ["--version"], { env: s.env })).stdout;
  return { s, releases, target, link, install, installed };
};

describe("install.sh", () => {
  it("installs the latest release in XDG_DATA_HOME and links ~/.local/bin/rotta to it", async () => {
    const { releases, target, link, install, installed } = await setUp();
    await release(releases, "2026.12.1", { latest: true });

    const result = await install();
    assert.strictEqual(result.code, 0, result.stderr);
    assert.strictEqual(await readlink(link), target);
    assert.strictEqual(await installed(), "rotta 2026.12.1\n");
    assert.include(result.stdout, "rotta setup --url <server>");
    // /usr/bin:/bin doesn't hold ~/.local/bin.
    assert.include(result.stderr, "isn't on your PATH");
  });

  it("installs a pinned release over the installed binary in place", async () => {
    const { s, releases, target, link, install, installed } = await setUp();
    await release(releases, "2026.12.1", { latest: true });
    await release(releases, "2026.12.2");
    assert.strictEqual((await install()).code, 0);
    const before = await stat(target);

    const bin = join(s.home, ".local", "bin");
    const result = await install({ ROTTA_VERSION: "v2026.12.2", PATH: `${bin}:/usr/bin:/bin` });
    assert.strictEqual(result.code, 0, result.stderr);
    assert.strictEqual(await installed(), "rotta 2026.12.2\n");
    assert.strictEqual(await readlink(link), target);
    // Renamed into place: a process running the old binary keeps its file.
    assert.notStrictEqual((await stat(target)).ino, before.ino);
    assert.deepStrictEqual(await readdir(join(target, "..")), ["rotta"]);
    assert.notInclude(result.stderr, "isn't on your PATH");
  });

  it("refuses a binary whose checksum isn't the one SHA256SUMS lists, keeping the installed one", async () => {
    const { target, releases, install, installed } = await setUp();
    await release(releases, "2026.12.1", { latest: true });
    await release(releases, "2026.12.2", {
      change: (files) => {
        for (const platform of platforms) {
          files.set(binaryName(platform), `#!/bin/sh\necho "rotta 2026.12.2 changed"\n`);
        }
      },
    });
    assert.strictEqual((await install()).code, 0);

    const result = await install({ ROTTA_VERSION: "2026.12.2" });
    assert.strictEqual(result.code, 1);
    assert.match(result.stderr, /refusing to install rotta-\S+: its SHA-256 is/);
    assert.strictEqual(await installed(), "rotta 2026.12.1\n");
    assert.deepStrictEqual(await readdir(join(target, "..")), ["rotta"]);
  });

  it("refuses a binary SHA256SUMS doesn't list", async () => {
    const { releases, link, install } = await setUp();
    await release(releases, "2026.12.1", {
      latest: true,
      change: (files) => files.set("SHA256SUMS", ""),
    });
    const result = await install();
    assert.strictEqual(result.code, 1);
    assert.match(result.stderr, /SHA256SUMS has no checksum for rotta-/);
    await stat(link).then(
      () => assert.fail(`${link} was made`),
      () => {},
    );
  });

  it("replaces another link at ~/.local/bin/rotta, saying so, but leaves a file there", async () => {
    const { s, releases, target, link, install } = await setUp();
    await release(releases, "2026.12.1", { latest: true });
    await mkdir(join(s.home, ".local", "bin"), { recursive: true });
    const elsewhere = join(s.home, "elsewhere");
    await symlink(elsewhere, link);
    const relinked = await install();
    assert.strictEqual(relinked.code, 0, relinked.stderr);
    assert.strictEqual(await readlink(link), target);
    assert.include(relinked.stdout, `replacing its link to ${elsewhere}`);

    await rm(link);
    await writeFile(link, "a file of the user's\n");
    const kept = await install();
    assert.strictEqual(kept.code, 0, kept.stderr);
    assert.strictEqual(await readFile(link, "utf8"), "a file of the user's\n");
    assert.include(kept.stderr, "isn't a link, so it's left as it is");
  });

  it("installs under ~/.local/share when XDG_DATA_HOME isn't an absolute path", async () => {
    const { s, releases, link, install } = await setUp();
    await release(releases, "2026.12.1", { latest: true });
    const result = await install({ XDG_DATA_HOME: "relative" });
    assert.strictEqual(result.code, 0, result.stderr);
    assert.strictEqual(
      await readlink(link),
      join(s.home, ".local", "share", "rotta", "bin", "rotta"),
    );
  });
});
