import type { IncomingMessage } from 'node:http';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { type McpRouteOptions, mcpRoute } from '../../src/idecore/mcp-route';
import { startServer } from '../../src/server/server';

const PATH = '/probe-mcp';
const KEYS: Record<string, string> = { 'tok-a': 'A', 'tok-b': 'B' };
const JSON_RPC = (body: object) => JSON.stringify({ jsonrpc: '2.0', ...body });
const INITIALIZE = JSON_RPC({ id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'raw', version: '0.0.0' } } });
const PING = JSON_RPC({ id: 99, method: 'ping' });

const authorize: McpRouteOptions['authorize'] = (req: IncomingMessage) => KEYS[(req.headers.authorization ?? '').replace(/^Bearer /, '')] ?? null;

async function setup() {
  const build = vi.fn<McpRouteOptions['build']>((key) => {
    const server = new McpServer({ name: 'probe', version: '1.0.0' });
    server.registerTool('whoami', { description: 'The key this server was built with.' }, async () => ({ content: [{ type: 'text', text: key }] }));
    return server;
  });
  const route = mcpRoute({ path: PATH, authorize, build });
  const server = await startServer({ port: 0, token: 'ui-token', snapshot: () => null, routes: [route] });
  onTestFinished(async () => {
    await route.close();
    await server.close();
  });
  const url = (query = '') => `http://127.0.0.1:${server.port}${PATH}${query}`;

  async function connect(token: string, query = ''): Promise<Client> {
    const client = new Client({ name: 'test', version: '0.0.0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(url(query)), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
    onTestFinished(() => client.close());
    return client;
  }

  async function post(headers: Record<string, string>, body: string): Promise<number> {
    const response = await fetch(url(), { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers }, body });
    await response.text();
    return response.status;
  }

  const ping = (token: string, sessionId: string | undefined) => post({ authorization: `Bearer ${token}`, 'mcp-session-id': sessionId ?? '' }, PING);
  const whoami = async (client: Client) => ((await client.callTool({ name: 'whoami' })).content as { text: string }[])[0]!.text;

  return { build, route, connect, post, ping, whoami };
}

describe('mcpRoute', () => {
  it('refuses a request its authorize rejects', async () => {
    const { build, post } = await setup();

    const statuses = [await post({}, INITIALIZE), await post({ authorization: 'Bearer nope' }, INITIALIZE)];

    expect([statuses, build.mock.calls]).toEqual([[401, 401], []]);
  });

  it('builds one server per mcp session with the key', async () => {
    const { build, connect, whoami } = await setup();

    const first = await connect('tok-a', '?card=1');
    const second = await connect('tok-a');
    const other = await connect('tok-b');

    expect(build.mock.calls.map(([key, query]) => [key, query.get('card')])).toEqual([['A', '1'], ['A', null], ['B', null]]);
    expect([await whoami(first), await whoami(second), await whoami(other)]).toEqual(['A', 'A', 'B']);
  });

  it('refuses a session opened by another card', async () => {
    const { connect, ping, whoami } = await setup();
    const client = await connect('tok-a');
    const sessionId = client.transport?.sessionId;
    expect(sessionId).toBeTruthy();

    const statuses = [await ping('tok-a', 'nope'), await ping('tok-b', sessionId), await ping('tok-a', sessionId)];

    expect(statuses).toEqual([404, 404, 200]);
    expect(await whoami(client)).toBe('A');
  });

  it("closeKey closes that key's sessions only", async () => {
    const { connect, ping, route } = await setup();
    const sessions = [await connect('tok-a'), await connect('tok-a'), await connect('tok-b')].map((client) => client.transport?.sessionId);

    await route.closeKey('A');
    await route.closeKey('nobody');

    expect([await ping('tok-a', sessions[0]), await ping('tok-a', sessions[1]), await ping('tok-b', sessions[2])]).toEqual([404, 404, 200]);
  });
});
