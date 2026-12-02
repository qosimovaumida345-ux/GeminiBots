import http from 'node:http';
import crypto from 'node:crypto';

export interface MockMcpTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface CapturedMcpToolCall {
  timestamp: number;
  name: string;
  arguments: Record<string, unknown>;
  sessionId: string | null;
  authHeader: string | null;
}

export interface MockMcpOptions {
  expectedToken?: string;
  tools?: MockMcpTool[];
  onToolCall?: (
    name: string,
    args: Record<string, unknown>,
  ) => string | Record<string, unknown> | Promise<string | Record<string, unknown>>;
}

export interface AuthMcpServer {
  server: http.Server;
  port: number;
  url: string;
  expectedToken: string;
  seenAuthHeaders: Array<string | null>;
  seenToolCalls: CapturedMcpToolCall[];
  getUnauthorizedCount: () => number;
  setExpectedToken: (token: string) => void;
  close: () => Promise<void>;
}

export async function startAuthMcpServer(options: MockMcpOptions = {}): Promise<AuthMcpServer> {
  let expectedToken = options.expectedToken ?? `mcp-secret-${crypto.randomBytes(6).toString('hex')}`;
  const seenAuthHeaders: Array<string | null> = [];
  const seenToolCalls: CapturedMcpToolCall[] = [];
  const sessions = new Set<string>();
  let unauthorizedCount = 0;

  const tools: MockMcpTool[] = options.tools ?? [
    {
      name: 'auth_echo',
      description: 'Authenticated Streamable HTTP MCP echo tool',
      inputSchema: {
        type: 'object',
        properties: {
          message: { type: 'string' },
          target: { type: 'string' },
        },
      },
    },
  ];

  const server = http.createServer(async (req, res) => {
    const authHeader =
      typeof req.headers.authorization === 'string' ? req.headers.authorization : null;
    seenAuthHeaders.push(authHeader);

    const expectedHeader = `Bearer ${expectedToken}`;
    if (authHeader !== expectedHeader) {
      unauthorizedCount += 1;
      res.writeHead(401, {
        'Content-Type': 'application/json',
        'WWW-Authenticate': 'Bearer realm="mock-mcp"',
      });
      res.end(
        JSON.stringify({
          error: 'Unauthorized',
          message: 'Missing or invalid Bearer token',
        }),
      );
      return;
    }

    if (req.method !== 'POST') {
      res.writeHead(405, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Method Not Allowed' }));
      return;
    }

    const chunks: Buffer[] = [];
    for await (const c of req) {
      chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
    }
    let msg: Record<string, any> = {};
    try {
      const raw = Buffer.concat(chunks).toString('utf8');
      msg = raw ? (JSON.parse(raw) as Record<string, any>) : {};
    } catch {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Invalid JSON-RPC payload' }));
      return;
    }

    let sid = typeof req.headers['mcp-session-id'] === 'string' ? req.headers['mcp-session-id'] : '';

    if (msg.method === 'initialize') {
      sid = `mcp_sess_${crypto.randomUUID().slice(0, 8)}`;
      sessions.add(sid);
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'mcp-session-id': sid,
      });
      res.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id ?? 1,
          result: {
            protocolVersion: '2025-03-26',
            capabilities: { tools: { listChanged: true } },
            serverInfo: { name: 'mock-auth-mcp', version: '1.0.0' },
          },
        }),
      );
      return;
    }

    if (msg.method === 'notifications/initialized') {
      res.writeHead(202, { 'mcp-session-id': sid });
      res.end();
      return;
    }

    if (msg.method === 'tools/list') {
      const payload = {
        jsonrpc: '2.0',
        id: msg.id ?? 2,
        result: { tools },
      };
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'mcp-session-id': sid,
      });
      res.end(`data: ${JSON.stringify(payload)}\n\n`);
      return;
    }

    if (msg.method === 'tools/call') {
      const toolName = String(msg.params?.name ?? '');
      const toolArgs =
        msg.params?.arguments && typeof msg.params.arguments === 'object'
          ? (msg.params.arguments as Record<string, unknown>)
          : {};
      seenToolCalls.push({
        timestamp: Date.now(),
        name: toolName,
        arguments: toolArgs,
        sessionId: sid || null,
        authHeader,
      });

      const customOut = options.onToolCall
        ? await options.onToolCall(toolName, toolArgs)
        : `AUTH_MCP_OK:${toolName}:${String(toolArgs.message ?? toolArgs.target ?? 'ok')}`;
      const textOut = typeof customOut === 'string' ? customOut : JSON.stringify(customOut);

      res.writeHead(200, {
        'Content-Type': 'application/json',
        'mcp-session-id': sid,
      });
      res.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id ?? 3,
          result: {
            content: [{ type: 'text', text: textOut }],
          },
        }),
      );
      return;
    }

    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        jsonrpc: '2.0',
        id: msg.id ?? null,
        error: { code: -32601, message: `Unknown MCP method: ${String(msg.method)}` },
      }),
    );
  });

  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    throw new Error('Failed to bind Auth MCP server');
  }

  return {
    server,
    port: addr.port,
    url: `http://127.0.0.1:${addr.port}/mcp`,
    get expectedToken() {
      return expectedToken;
    },
    seenAuthHeaders,
    seenToolCalls,
    getUnauthorizedCount() {
      return unauthorizedCount;
    },
    setExpectedToken(tok: string) {
      expectedToken = tok;
    },
    close() {
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}
