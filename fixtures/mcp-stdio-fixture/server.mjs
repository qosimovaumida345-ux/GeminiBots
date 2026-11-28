import readline from 'node:readline';

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on('line', (line) => {
  if (!line.trim()) return;
  let req;
  try {
    req = JSON.parse(line);
  } catch {
    return;
  }
  if (req.method === 'initialize') {
    process.stdout.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: req.id,
        result: {
          protocolVersion: '2025-03-26',
          capabilities: { tools: { listChanged: true } },
          serverInfo: { name: 'mcp-stdio-fixture', version: '0.1.0' },
        },
      }) + '\n',
    );
  } else if (req.method === 'tools/list') {
    const cursor = req.params?.cursor;
    if (!cursor) {
      process.stdout.write(
        JSON.stringify({
          jsonrpc: '2.0',
          id: req.id,
          result: {
            tools: [
              {
                name: 'echo_uz',
                description: 'Matnni qaytaruvchi lokal stdio MCP vositasi',
                inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
              },
            ],
            nextCursor: 'page_2',
          },
        }) + '\n',
      );
    } else {
      process.stdout.write(
        JSON.stringify({
          jsonrpc: '2.0',
          id: req.id,
          result: {
            tools: [
              {
                name: 'sum_numbers',
                description: 'Ikki sonni qoshadi',
                inputSchema: { type: 'object', properties: { a: { type: 'number' }, b: { type: 'number' } } },
              },
            ],
          },
        }) + '\n',
      );
    }
  } else if (req.method === 'tools/call') {
    const name = req.params?.name;
    const args = req.params?.arguments || {};
    if (name === 'echo_uz') {
      process.stdout.write(
        JSON.stringify({
          jsonrpc: '2.0',
          id: req.id,
          result: { content: [{ type: 'text', text: `STDIO_ECHO:${args.text || ''}` }] },
        }) + '\n',
      );
    } else if (name === 'sum_numbers') {
      const sum = Number(args.a || 0) + Number(args.b || 0);
      process.stdout.write(
        JSON.stringify({
          jsonrpc: '2.0',
          id: req.id,
          result: { content: [{ type: 'text', text: String(sum) }] },
        }) + '\n',
      );
    } else {
      process.stdout.write(
        JSON.stringify({ jsonrpc: '2.0', id: req.id, error: { code: -32601, message: 'Tool not found' } }) + '\n',
      );
    }
  }
});
