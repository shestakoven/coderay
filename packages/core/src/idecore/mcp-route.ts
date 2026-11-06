import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { BodyError, readJsonBody } from '../server/agent-http';
import type { HttpRoute } from '../server/server';

export interface IdecoreRoute extends HttpRoute {
  close(): Promise<void>;
}

export interface McpRouteOptions {
  path: string;
  authorize: (req: IncomingMessage) => string | null;
  build: (key: string, query: URLSearchParams) => McpServer;
}

export interface McpRoute extends IdecoreRoute {
  closeKey(key: string): Promise<void>;
}

const MAX_BODY_BYTES = 4 * 1024 * 1024;

interface Session {
  key: string;
  transport: StreamableHTTPServerTransport;
}

/** MCP over Streamable HTTP: each mcp session gets its own server, built for the key its first request was authorized with and usable with that key only. */
export function mcpRoute(options: McpRouteOptions): McpRoute {
  const sessions = new Map<string, Session>();

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const key = options.authorize(req);
    if (key === null) {
      res.writeHead(401).end();
      return;
    }
    let body: unknown;
    try {
      body = req.method === 'POST' ? await readJsonBody(req, MAX_BODY_BYTES) : undefined;
    } catch (error) {
      res.writeHead(error instanceof BodyError ? error.status : 400).end();
      return;
    }
    const sessionId = req.headers['mcp-session-id'];
    if (typeof sessionId === 'string') {
      const session = sessions.get(sessionId);
      if (session === undefined || session.key !== key) {
        res.writeHead(404).end();
        return;
      }
      await session.transport.handleRequest(req, res, body);
      return;
    }
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      onsessioninitialized: (id) => {
        sessions.set(id, { key, transport });
      },
    });
    transport.onclose = () => {
      if (transport.sessionId) sessions.delete(transport.sessionId);
    };
    await options.build(key, new URL(req.url ?? '/', 'http://localhost').searchParams).connect(transport);
    await transport.handleRequest(req, res, body);
  };

  const closeAll = async (open: Session[]): Promise<void> => {
    for (const [id, session] of sessions) if (open.includes(session)) sessions.delete(id);
    await Promise.all(open.map((session) => session.transport.close()));
  };

  return {
    path: options.path,
    handle(req, res) {
      handle(req, res).catch((error: unknown) => {
        console.error(`mcp ${options.path}: could not handle a request`, error);
        if (!res.headersSent) res.writeHead(500).end();
      });
    },
    closeKey: (key) => closeAll([...sessions.values()].filter((session) => session.key === key)),
    close: () => closeAll([...sessions.values()]),
  };
}
