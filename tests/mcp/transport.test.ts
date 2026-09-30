import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { createClient, HTTPError, post, protocolVersion, type MCPClient } from './client.js';
import { startServer, type TestServer } from './launcher.js';

let server: TestServer;
let client: MCPClient;
beforeAll(async () => {
  server = await startServer({ otherProjects: ['other'] });
  client = createClient(server.url);
  expect(await client.tool('list')).toEqual({ items: [] });
});
afterAll(async () => { await server?.stop(); });

describe('MCP routing and write guards', () => {
  test.each(['wrong owner', 'unconfigured project'])('%s is a 404 naming configured projects', async which => {
    const url = new URL(server.url);
    url.pathname = which === 'wrong owner' ? `/unknown/${server.project}/mcp` : `/${server.owner}/unknown/mcp`;
    const response = await post(url.href, { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
    expect(response.status).toBe(404);
    const body = await response.json() as { error: string; code: string; detail: { configured: string[] } };
    expect(body.code).toBe('not_found');
    expect(body.detail.configured.sort()).toEqual(server.projects.map(project => `${server.owner}/${project}`).sort());
    for (const configured of body.detail.configured) expect(body.error).toContain(configured);
    await expect(createClient(url.href).request('server/discover')).rejects.toMatchObject({ status: 404 });
  });

  const refusedWrites: { label: string; headers: Record<string, string>; status: number; code: string }[] = [
    { label: 'cross-site fetch', headers: { Origin: 'https://untrusted.example', 'Sec-Fetch-Site': 'cross-site' }, status: 403, code: 'cross_origin' },
    { label: 'Origin-only browser', headers: { Origin: 'https://untrusted.example' }, status: 403, code: 'cross_origin' },
    { label: 'non-JSON body', headers: { 'Content-Type': 'text/plain' }, status: 415, code: 'unsupported_media_type' },
  ];
  test.each(refusedWrites)('$label write is refused without creating a thing', async ({ label, headers, status, code }) => {
    const title = `MCP refused transport ${label}`;
    const response = await post(server.url, {
      jsonrpc: '2.0', id: 1, method: 'tools/call', params: {
        name: 'new', arguments: { title },
        _meta: {
          'io.modelcontextprotocol/protocolVersion': protocolVersion,
          'io.modelcontextprotocol/clientInfo': { name: 'pi', version: 'guard-suite' },
          'io.modelcontextprotocol/clientCapabilities': {},
        },
      },
    }, { 'MCP-Protocol-Version': protocolVersion, 'Mcp-Method': 'tools/call', 'Mcp-Name': 'new', ...headers });
    expect(response.status).toBe(status);
    expect(await response.json()).toMatchObject({ code });
    const listed = await client.tool<{ items: { title: string }[] }>('list');
    expect(listed.items.some(thing => thing.title === title)).toBe(false);
  });

  test('transport errors remain distinct from tool errors', async () => {
    const url = new URL(server.url);
    url.pathname = `/${server.owner}/unconfigured/mcp`;
    await expect(createClient(url.href).callTool('list')).rejects.toBeInstanceOf(HTTPError);
  });
});
