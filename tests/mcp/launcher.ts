import { execFile, spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { inject } from 'vitest';
import type { TestProject } from 'vitest/node';
import { createClient } from './client.js';

const root = fileURLToPath(new URL('../../', import.meta.url));

declare module 'vitest' {
  export interface ProvidedContext {
    mcpBinary: string;
  }
}

// Vitest runs this once; workers share the build, never a store or server.
export default async function setup(project: TestProject) {
  const buildDir = await mkdtemp(join(tmpdir(), 'things-mcp-build-'));
  try {
    const binary = join(buildDir, 'things');
    await promisify(execFile)('go', ['build', '-o', binary, './cmd/things'], {
      cwd: root,
      // A release tag inherited through GOFLAGS would bypass store isolation.
      env: { ...process.env, GOFLAGS: '' },
      timeout: 120_000,
    });
    project.provide('mcpBinary', binary);
  } catch (error) {
    await rm(buildDir, { recursive: true, force: true });
    throw error;
  }
  return () => rm(buildDir, { recursive: true, force: true });
}

async function freePort(): Promise<number> {
  const listener = createServer();
  await new Promise<void>((resolve, reject) => {
    listener.once('error', reject);
    listener.listen(0, '127.0.0.1', resolve);
  });
  const address = listener.address();
  if (address === null || typeof address === 'string') throw new Error('No TCP port allocated');
  const port = address.port;
  await new Promise<void>((resolve, reject) => listener.close(error => error ? reject(error) : resolve()));
  return port;
}

export interface TestServer {
  url: string;
  owner: string;
  project: string;
  projects: string[];
  stop(): Promise<void>;
}

export interface ServerOptions {
  owner?: string;
  project?: string;
  otherProjects?: string[];
}

export async function startServer(options: ServerOptions = {}): Promise<TestServer> {
  const owner = options.owner ?? 'suite-owner';
  const project = options.project ?? 'things';
  const projects = [project, ...(options.otherProjects ?? [])];
  const port = await freePort();
  const store = await mkdtemp(join(tmpdir(), 'things-mcp-store-'));
  let cleanup: (() => Promise<void>) | undefined;
  try {
    await writeFile(join(store, 'config.json'), JSON.stringify({
      owner,
      projects: Object.fromEntries(projects.map(name => [name, [`project:mcp-suite-${name}`]])),
    }));
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('THINGS_')));
    const child = spawn(inject('mcpBinary'), ['serve'], {
      cwd: store,
      env: { ...env, THINGS_ISOLATED_DIR: store, THINGS_WEB_PORT: String(port) },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let logs = '';
    const log = (chunk: Buffer) => { logs = (logs + chunk.toString()).slice(-16_384); };
    child.stdout.on('data', log);
    child.stderr.on('data', log);
    let ended = false;
    let failure: Error | undefined;
    const closed = new Promise<void>(resolve => {
      child.once('error', error => { failure = error; });
      child.once('close', () => { ended = true; resolve(); });
    });
    let stopping: Promise<void> | undefined;
    cleanup = () => stopping ??= (async () => {
      if (!ended) child.kill('SIGTERM');
      const timer = setTimeout(() => { if (!ended) child.kill('SIGKILL'); }, 6_000);
      try {
        await closed;
      } finally {
        clearTimeout(timer);
        await rm(store, { recursive: true, force: true });
      }
    })();

    const url = `http://127.0.0.1:${port}/${owner}/${project}/mcp`;
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline) {
      if (ended || failure) throw new Error(`MCP server exited before readiness: ${failure?.message ?? ''}\n${logs}`);
      // Don't accept a different process that won the race for the free port.
      let ownsPort = false;
      try {
        const lock = JSON.parse(await readFile(join(store, 'things.db.web.lock'), 'utf8')) as { pid: number; port: number };
        ownsPort = lock.pid === child.pid && lock.port === port;
      } catch { /* The server hasn't written its lock yet. */ }
      if (ownsPort) {
        await createClient(url).request('server/discover');
        if (ended) throw new Error(`MCP server exited during readiness:\n${logs}`);
        return { url, owner, project, projects, stop: cleanup };
      }
      await delay(25);
    }
    throw new Error(`MCP server wasn't ready within 20 seconds:\n${logs}`);
  } catch (error) {
    if (cleanup) await cleanup();
    else await rm(store, { recursive: true, force: true });
    throw error;
  }
}
