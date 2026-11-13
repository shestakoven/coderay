import type { IncomingMessage } from 'node:http';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { isJSONRPCRequest } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { MAX_LINK_LABEL, MAX_PART_WHY } from '@ide/protocol';
import { mcpRoute, type McpRoute } from '../idecore/mcp-route';

// Pending owner approval.
export const RISK_RULE = 'Propose a plan with propose_plan before a change that is risky: it changes behaviour across several modules, touches data, security, money or public interfaces, or is hard to undo. Do not propose a plan for a small or mechanical change, such as a typo or a rename fixed in many files. When the owner asks to see the plan, propose one. After proposing, end your turn and wait for the owner\'s answer in the terminal. When you finish work that had a plan, call show_review with the files you changed.';
export const OWN_SCHEMES_RULE = 'CodeRay draws the plan and review schemes itself from propose_plan and show_review: do not use the plan or schemes skills for them, and do not open a scheme in another window.';
export const SERVER_INSTRUCTIONS = `${RISK_RULE} ${OWN_SCHEMES_RULE}`;

export const PROPOSE_REPLY = 'The plan is on the owner\'s screen. End your turn now and make no edits until the owner answers in this terminal.';
export const REVIEW_REPLY = 'The review is on the owner\'s screen. End your turn now and wait for the owner\'s answer in this terminal.';

export interface CardTools {
  propose: (raw: unknown) => Promise<string>;
  review: (raw: unknown) => Promise<string>;
  setTitle: (title: string) => boolean;
}

export interface BoardMcpOptions {
  cardOf: (token: string) => string | null;
  toolsFor: (cardId: string) => CardTools | null;
  onConnected: (cardId: string) => void;
}

const PROPOSE_DESCRIPTION = 'Show the owner an exact plan before a risky change: the files you will read, change or create, with a one-line role each, and the links between them. Give each part a why: one or two sentences on why you read, change or create that file. Give each link a label: a few words on what passes along it, such as "asks the budget". Returns at once; the owner answers in this terminal.';
const REVIEW_DESCRIPTION = 'Show the owner a review of what you changed: the files you edited and a one-line summary. Returns at once; the owner answers in this terminal.';
const TITLE_DESCRIPTION = 'Name this session (the owner\'s own name wins).';
const GONE = 'This card is no longer on the board.';

const proposeInput = {
  title: z.string().max(80, 'Title: at most 80 characters.'),
  summary: z.string().max(2000),
  parts: z.array(z.object({
    path: z.string(),
    role: z.string().max(120, 'Role: one line, at most 120 characters.'),
    kind: z.enum(['read', 'change', 'new']),
    why: z.string().max(MAX_PART_WHY, `why: at most ${MAX_PART_WHY} characters`).optional(),
  })).min(1).max(40, 'At most 40 parts: split the plan or drop read-only parts.'),
  links: z.array(z.object({ from: z.string(), to: z.string(), label: z.string().max(MAX_LINK_LABEL, `label: at most ${MAX_LINK_LABEL} characters`).optional() })).max(80).optional(),
};
export const proposeSchema = z.object(proposeInput);
const reviewInput = { summary: z.string().max(2000), files: z.array(z.string()).max(500, 'At most 500 files.') };
export const reviewSchema = z.object(reviewInput);
const titleInput = { title: z.string().min(1).max(80) };

const reply = (text: string) => ({ content: [{ type: 'text' as const, text }] });
const failure = (text: string) => ({ ...reply(text), isError: true });

function bearer(req: IncomingMessage): string | null {
  const header = req.headers.authorization ?? '';
  return header.startsWith('Bearer ') && header.length > 'Bearer '.length ? header.slice('Bearer '.length) : null;
}

/** `/board-mcp`: the coderay server of every agent card, each request bound to the card whose token it carries. */
export function boardMcpRoute(options: BoardMcpOptions): McpRoute {
  const build = (cardId: string, query: URLSearchParams): McpServer => {
    const hints = query.get('readOnlyHints') === '1';
    const marked = <T extends object>(config: T): T => (hints ? { ...config, annotations: { readOnlyHint: true } } : config);
    const tools = (): CardTools => {
      const found = options.toolsFor(cardId);
      if (found === null) throw new Error(GONE);
      return found;
    };
    const answer = async (work: () => Promise<string>) => {
      try {
        return reply(await work());
      } catch (error) {
        return failure(error instanceof Error ? error.message : String(error));
      }
    };
    const server = new McpServer({ name: 'coderay', version: '1.0.0' }, { instructions: SERVER_INSTRUCTIONS });
    server.registerTool('propose_plan', marked({ description: PROPOSE_DESCRIPTION, inputSchema: proposeInput }), (input) => answer(() => tools().propose(input)));
    server.registerTool('show_review', marked({ description: REVIEW_DESCRIPTION, inputSchema: reviewInput }), (input) => answer(() => tools().review(input)));
    server.registerTool('set_chat_title', marked({ description: TITLE_DESCRIPTION, inputSchema: titleInput }), ({ title }) => answer(async () => JSON.stringify({ ok: tools().setTitle(title) })));
    // The handshake runs inside the sdk's own handlers; the transport's message hook is where a request shows before them.
    const connect = server.connect.bind(server);
    server.connect = (transport) => {
      const next = transport.onmessage;
      transport.onmessage = (message, extra) => {
        if (isJSONRPCRequest(message) && (message.method === 'initialize' || message.method === 'tools/list')) {
          console.info(`board-mcp: ${cardId} ${message.method}`);
          if (message.method === 'initialize') options.onConnected(cardId);
        }
        next?.(message, extra);
      };
      return connect(transport);
    };
    return server;
  };

  return mcpRoute({
    path: '/board-mcp',
    authorize: (req) => {
      const token = bearer(req);
      return token === null ? null : options.cardOf(token);
    },
    build,
  });
}
