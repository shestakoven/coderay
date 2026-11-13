import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { describe, expect, it, onTestFinished, vi, type Mock } from 'vitest';
import { boardMcpRoute, type CardTools, OWN_SCHEMES_RULE, PROPOSE_REPLY, REVIEW_REPLY, RISK_RULE, SERVER_INSTRUCTIONS } from '../../src/board/board-mcp';
import { startServer } from '../../src/server/server';

const CARD_A = '0123456789abcdef';
const CARD_B = 'fedcba9876543210';
const TOKENS: Record<string, string> = { 'tok-a': CARD_A, 'tok-b': CARD_B };

const PLAN = { title: 'Fix login', summary: 'Rework the session check.', parts: [{ path: 'src/auth.ts', role: 'Changes the check', kind: 'change' }], links: [{ from: 'src/auth.ts', to: 'src/session.ts' }] };
const REVIEW = { summary: 'Moved the check into auth.ts.', files: ['src/auth.ts'] };

const text = (result: unknown) => (((result as { content?: unknown }).content ?? []) as { text?: string }[]).map((part) => part.text ?? '').join('');

function cardTools(): { propose: Mock<CardTools['propose']>; review: Mock<CardTools['review']>; setTitle: Mock<CardTools['setTitle']> } {
  return {
    propose: vi.fn<CardTools['propose']>(async () => PROPOSE_REPLY),
    review: vi.fn<CardTools['review']>(async () => REVIEW_REPLY),
    setTitle: vi.fn<CardTools['setTitle']>(() => true),
  };
}

async function setup() {
  const cards = { [CARD_A]: cardTools(), [CARD_B]: cardTools() };
  const connected: string[] = [];
  const route = boardMcpRoute({ cardOf: (token) => TOKENS[token] ?? null, toolsFor: (cardId) => cards[cardId as keyof typeof cards] ?? null, onConnected: (cardId) => connected.push(cardId) });
  const server = await startServer({ port: 0, token: 'ui-token', snapshot: () => null, routes: [route] });
  onTestFinished(async () => {
    await route.close();
    await server.close();
  });
  const connect = async (token: string, query = ''): Promise<Client> => {
    const client = new Client({ name: 'test', version: '0.0.0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${server.port}/board-mcp${query}`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
    onTestFinished(() => client.close());
    return client;
  };
  const post = async (headers: Record<string, string>): Promise<number> => {
    const initialize = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'raw', version: '0.0.0' } } };
    const response = await fetch(`http://127.0.0.1:${server.port}/board-mcp`, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers }, body: JSON.stringify(initialize) });
    await response.text();
    return response.status;
  };
  return { cards, connected, connect, post };
}

describe('boardMcpRoute', () => {
  it('lists the three tools under coderay with the risk rule', async () => {
    const { connect } = await setup();
    const client = await connect('tok-a');

    const { tools } = await client.listTools();

    expect(client.getServerVersion()).toMatchObject({ name: 'coderay', version: '1.0.0' });
    expect(RISK_RULE).not.toBe('');
    expect(client.getInstructions()).toBe(SERVER_INSTRUCTIONS);
    const descriptions = Object.fromEntries(tools.map((tool) => [tool.name, tool.description]));
    expect(descriptions).toEqual({
      propose_plan: expect.stringMatching(/^Show the owner an exact plan before a risky change.*Returns at once; the owner answers in this terminal\./s),
      show_review: 'Show the owner a review of what you changed: the files you edited and a one-line summary. Returns at once; the owner answers in this terminal.',
      set_chat_title: "Name this session (the owner's own name wins).",
    });
    expect(descriptions.propose_plan).toMatch(/\bwhy\b/i);
    expect(descriptions.propose_plan).toMatch(/\blabel/i);
  });

  it('the server instructions carry the risk rule and tell the model CodeRay draws schemes itself', async () => {
    const { connect } = await setup();
    const client = await connect('tok-a');

    const instructions = client.getInstructions() ?? '';

    expect(instructions.startsWith(RISK_RULE)).toBe(true);
    expect(instructions).toContain(OWN_SCHEMES_RULE);
    expect(OWN_SCHEMES_RULE).toMatch(/schemes/);
    expect(OWN_SCHEMES_RULE).toMatch(/skills/);
    expect(OWN_SCHEMES_RULE).toMatch(/propose_plan/);
  });

  it('routes a call to the card of its token', async () => {
    const { cards, connected, connect, post } = await setup();
    await expect(connect('nope')).rejects.toMatchObject({ code: 401 });
    expect([await post({}), await post({ authorization: 'Bearer ' }), await post({ authorization: 'Digest tok-a' })]).toEqual([401, 401, 401]);
    const a = await connect('tok-a');
    const b = await connect('tok-b');
    expect(connected).toEqual([CARD_A, CARD_B]);
    cards[CARD_B].propose.mockRejectedValue(new Error('Not available yet.'));

    const proposed = await a.callTool({ name: 'propose_plan', arguments: PLAN });
    const reviewed = await a.callTool({ name: 'show_review', arguments: REVIEW });
    const named = await a.callTool({ name: 'set_chat_title', arguments: { title: 'Login fix' } });
    const refused = await b.callTool({ name: 'propose_plan', arguments: PLAN });

    expect([proposed.isError ?? false, text(proposed), reviewed.isError ?? false, text(reviewed), named.isError ?? false]).toEqual([false, PROPOSE_REPLY, false, REVIEW_REPLY, false]);
    expect([refused.isError, text(refused)]).toEqual([true, expect.stringContaining('Not available yet.')]);
    expect(cards[CARD_A].propose.mock.calls).toEqual([[PLAN]]);
    expect(cards[CARD_A].review.mock.calls).toEqual([[REVIEW]]);
    expect(cards[CARD_A].setTitle.mock.calls).toEqual([['Login fix']]);
    expect(cards[CARD_B].propose).toHaveBeenCalledTimes(1);
    expect([cards[CARD_B].review, cards[CARD_B].setTitle].map((fn) => fn.mock.calls.length)).toEqual([0, 0]);
  });

  it('marks read-only hints when asked', async () => {
    const { connect } = await setup();
    const hints = async (query: string) => (await (await connect('tok-a', query)).listTools()).tools.map((tool) => [tool.name, tool.annotations?.readOnlyHint ?? null]);

    expect([await hints('?readOnlyHints=1'), await hints('')]).toEqual([
      [['propose_plan', true], ['show_review', true], ['set_chat_title', true]],
      [['propose_plan', null], ['show_review', null], ['set_chat_title', null]],
    ]);
  });

  it('tells the model which limit a call broke', async () => {
    const { cards, connect } = await setup();
    const client = await connect('tok-a');
    const part = { path: 'src/a.ts', role: 'Reads it', kind: 'read' };
    const calls: [string, Record<string, unknown>, string][] = [
      ['propose_plan', { ...PLAN, title: 'x'.repeat(81) }, 'Title: at most 80 characters.'],
      ['propose_plan', { ...PLAN, parts: [{ ...part, role: 'x'.repeat(121) }] }, 'Role: one line, at most 120 characters.'],
      ['propose_plan', { ...PLAN, parts: Array.from({ length: 41 }, () => part) }, 'At most 40 parts: split the plan or drop read-only parts.'],
      ['show_review', { ...REVIEW, files: Array.from({ length: 501 }, (_, i) => `src/f${i}.ts`) }, 'At most 500 files.'],
    ];

    for (const [name, args, message] of calls) {
      const result = await client.callTool({ name, arguments: args });
      expect([name, result.isError, text(result)], message).toEqual([name, true, expect.stringContaining(message)]);
    }
    expect([cards[CARD_A].propose, cards[CARD_A].review].map((fn) => fn.mock.calls.length)).toEqual([0, 0]);
  });

  it('propose_plan accepts why and label within limits and refuses longer text', async () => {
    const { cards, connect } = await setup();
    const client = await connect('tok-a');
    const [part] = PLAN.parts;
    const [link] = PLAN.links;
    const fits = { ...PLAN, parts: [{ ...part, why: 'w'.repeat(300) }], links: [{ ...link, label: 'l'.repeat(60) }] };

    const accepted = await client.callTool({ name: 'propose_plan', arguments: fits });

    expect([accepted.isError ?? false, text(accepted)]).toEqual([false, PROPOSE_REPLY]);
    expect(cards[CARD_A].propose.mock.calls).toEqual([[fits]]);

    const refusals: [Record<string, unknown>, string][] = [
      [{ ...PLAN, parts: [{ ...part, why: 'w'.repeat(301) }] }, 'why: at most 300 characters'],
      [{ ...PLAN, links: [{ ...link, label: 'l'.repeat(61) }] }, 'label: at most 60 characters'],
    ];
    for (const [args, message] of refusals) {
      const result = await client.callTool({ name: 'propose_plan', arguments: args });
      expect([result.isError, text(result)], message).toEqual([true, expect.stringContaining(message)]);
    }
    expect(cards[CARD_A].propose).toHaveBeenCalledTimes(1);
  });
});
