import http from 'node:http';
import crypto from 'node:crypto';

export function startMcpHttpFixture(port = 0) {
  const sessions = new Set();
  const server = http.createServer(async (req, res) => {
    if (req.method !== 'POST') {
      res.writeHead(405);
      res.end();
      return;
    }
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const msg = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    let sid = req.headers['mcp-session-id'];

    if (msg.method === 'initialize') {
      sid = `sess_${crypto.randomUUID().slice(0, 8)}`;
      sessions.add(sid);
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'mcp-session-id': sid,
      });
      res.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            protocolVersion: '2025-03-26',
            capabilities: { tools: { listChanged: true } },
            serverInfo: { name: 'mcp-http-fixture', version: '0.1.0' },
          },
        }),
      );
      return;
    }

    if (msg.method === 'tools/list') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'mcp-session-id': String(sid || '') });
      const payload = {
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          tools: [
            {
              name: 'http_status_check',
              description: 'Streamable HTTP MCP fixture tool',
              inputSchema: { type: 'object', properties: { target: { type: 'string' } } },
            },
          ],
        },
      };
      res.end(`data: ${JSON.stringify(payload)}\n\n`);
      return;
    }

    if (msg.method === 'tools/call') {
      res.writeHead(200, { 'Content-Type': 'application/json', 'mcp-session-id': String(sid || '') });
      res.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            content: [{ type: 'text', text: `HTTP_MCP_OK:${msg.params?.arguments?.target || 'default'}` }],
          },
        }),
      );
      return;
    }

    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Unknown MCP method' }));
  });

  return new Promise((resolve) => {
    server.listen(port, '127.0.0.1', () => {
      const addr = server.address();
      resolve({ server, url: `http://127.0.0.1:${addr.port}/mcp` });
    });
  });
}
