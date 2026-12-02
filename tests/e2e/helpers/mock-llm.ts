import http from 'node:http';
import crypto from 'node:crypto';

export interface MockLlmToolCall {
  id?: string;
  name: string;
  arguments: string | Record<string, unknown>;
}

export interface MockLlmUsage {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
}

export interface MockLlmScript {
  status?: number;
  errorBody?: unknown;
  delayMs?: number;
  chunkDelayMs?: number;
  reasoningContent?: string;
  reasoningChunks?: string[];
  toolCalls?: MockLlmToolCall[];
  content?: string;
  contentChunks?: string[];
  finishReason?: string;
  usage?: MockLlmUsage;
}

export interface CapturedLlmRequest {
  index: number;
  timestamp: number;
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: Record<string, unknown>;
  model: string;
  messages: Array<Record<string, unknown>>;
  reasoningEffort: string | null;
  tools: Array<Record<string, unknown>>;
  promptText: string;
}

export interface MockLlmMatcher {
  model?: string | RegExp;
  turn?: number;
  promptIncludes?: string | RegExp;
  predicate?: (req: CapturedLlmRequest, turnIndex: number) => boolean;
}

export type MockLlmHandler =
  | MockLlmScript
  | ((req: CapturedLlmRequest, turnIndex: number) => MockLlmScript | Promise<MockLlmScript>);

export interface MockLlmRule {
  match?: MockLlmMatcher;
  handler: MockLlmHandler;
  once?: boolean;
}

export interface MockLlmOptions {
  models?: Array<{ id: string; name?: string; context_length?: number }>;
  defaultHandler?: MockLlmHandler;
}

export interface MockLlmServer {
  server: http.Server;
  port: number;
  url: string;
  baseUrl: string;
  seenRequests: CapturedLlmRequest[];
  enqueue: (handler: MockLlmHandler, match?: MockLlmMatcher) => void;
  addRule: (rule: MockLlmRule) => void;
  setDefaultHandler: (handler: MockLlmHandler) => void;
  clearRequests: () => void;
  reset: () => void;
  close: () => Promise<void>;
}

function extractPromptText(messages: Array<Record<string, unknown>>): string {
  return messages
    .map((m) => {
      const c = m.content;
      if (typeof c === 'string') return c;
      if (Array.isArray(c)) {
        return c
          .map((part) => {
            if (typeof part === 'string') return part;
            if (part && typeof part === 'object' && 'text' in part) {
              return String((part as Record<string, unknown>).text ?? '');
            }
            return '';
          })
          .join(' ');
      }
      return '';
    })
    .join('\n');
}

function matchesRule(matcher: MockLlmMatcher | undefined, req: CapturedLlmRequest, turnIndex: number): boolean {
  if (!matcher) return true;
  if (matcher.model !== undefined) {
    if (typeof matcher.model === 'string' && req.model !== matcher.model) return false;
    if (matcher.model instanceof RegExp && !matcher.model.test(req.model)) return false;
  }
  if (matcher.turn !== undefined && turnIndex !== matcher.turn) {
    return false;
  }
  if (matcher.promptIncludes !== undefined) {
    if (typeof matcher.promptIncludes === 'string' && !req.promptText.includes(matcher.promptIncludes)) {
      return false;
    }
    if (matcher.promptIncludes instanceof RegExp && !matcher.promptIncludes.test(req.promptText)) {
      return false;
    }
  }
  if (matcher.predicate && !matcher.predicate(req, turnIndex)) {
    return false;
  }
  return true;
}

async function sleep(ms: number): Promise<void> {
  if (ms > 0) {
    await new Promise((r) => setTimeout(r, ms));
  }
}

export async function startMockLlmServer(options: MockLlmOptions = {}): Promise<MockLlmServer> {
  const seenRequests: CapturedLlmRequest[] = [];
  const queue: MockLlmRule[] = [];
  const rules: MockLlmRule[] = [];
  let turnCounter = 0;

  const initialDefault: MockLlmHandler =
    options.defaultHandler ??
    ((req) => ({
      content: `Mock LLM (${req.model}) response for turn ${req.index}.`,
    }));
  let defaultHandler: MockLlmHandler = initialDefault;

  const modelCatalog = options.models ?? [
    { id: 'mock-coder', name: 'Mock Coder', context_length: 128000 },
    { id: 'mock-fast', name: 'Mock Fast', context_length: 128000 },
    { id: 'mock-thorough', name: 'Mock Thorough', context_length: 128000 },
  ];

  const server = http.createServer(async (req, res) => {
    const reqUrl = req.url || '/';
    const cleanPath = reqUrl.split('?')[0];
    const method = req.method || 'GET';

    if (method === 'GET' && (cleanPath === '/v1/models' || cleanPath === '/models')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          object: 'list',
          data: modelCatalog.map((m) => ({
            id: m.id,
            name: m.name ?? m.id,
            object: 'model',
            context_length: m.context_length ?? 128000,
            supported_parameters: ['tools', 'reasoning'],
            architecture: {
              input_modalities: ['text'],
              output_modalities: ['text'],
            },
          })),
        }),
      );
      return;
    }

    if (method === 'POST' && (cleanPath === '/v1/chat/completions' || cleanPath === '/chat/completions')) {
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      const rawBody = Buffer.concat(chunks).toString('utf8');
      let parsed: Record<string, unknown> = {};
      try {
        parsed = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : {};
      } catch {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'Invalid JSON request body' } }));
        return;
      }

      const messages = Array.isArray(parsed.messages)
        ? (parsed.messages as Array<Record<string, unknown>>)
        : [];
      const reasoningObj =
        parsed.reasoning && typeof parsed.reasoning === 'object'
          ? (parsed.reasoning as Record<string, unknown>)
          : null;
      const reasoningEffortRaw = parsed.reasoning_effort ?? reasoningObj?.effort ?? null;
      const turnIndex = turnCounter++;

      const captured: CapturedLlmRequest = {
        index: turnIndex,
        timestamp: Date.now(),
        method,
        url: reqUrl,
        headers: req.headers,
        body: parsed,
        model: String(parsed.model ?? 'mock-coder'),
        messages,
        reasoningEffort: reasoningEffortRaw ? String(reasoningEffortRaw) : null,
        tools: Array.isArray(parsed.tools) ? (parsed.tools as Array<Record<string, unknown>>) : [],
        promptText: extractPromptText(messages),
      };
      seenRequests.push(captured);

      let chosenHandler: MockLlmHandler = defaultHandler;
      const qIdx = queue.findIndex((item) => matchesRule(item.match, captured, turnIndex));
      if (qIdx >= 0) {
        const [item] = queue.splice(qIdx, 1);
        chosenHandler = item.handler;
      } else {
        const rIdx = rules.findIndex((item) => matchesRule(item.match, captured, turnIndex));
        if (rIdx >= 0) {
          const item = rules[rIdx];
          if (item.once) rules.splice(rIdx, 1);
          chosenHandler = item.handler;
        }
      }

      const script =
        typeof chosenHandler === 'function'
          ? await chosenHandler(captured, turnIndex)
          : chosenHandler;

      if (script.delayMs && script.delayMs > 0) {
        await sleep(script.delayMs);
      }

      if (script.status && script.status >= 400) {
        res.writeHead(script.status, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify(
            script.errorBody ?? {
              error: { message: `Mock LLM HTTP ${script.status}`, type: 'mock_error' },
            },
          ),
        );
        return;
      }

      const reasoningChunks =
        script.reasoningChunks ??
        (script.reasoningContent !== undefined ? [script.reasoningContent] : []);
      const contentChunks =
        script.contentChunks ??
        (script.content !== undefined ? [script.content] : []);
      const toolCalls = script.toolCalls ?? [];
      const finishReason =
        script.finishReason ?? (toolCalls.length > 0 ? 'tool_calls' : 'stop');

      const usage: MockLlmUsage = script.usage ?? {
        prompt_tokens: Math.max(16, Math.ceil(captured.promptText.length / 4)),
        completion_tokens: Math.max(
          8,
          Math.ceil(
            (reasoningChunks.join('').length +
              contentChunks.join('').length +
              JSON.stringify(toolCalls).length) /
              4,
          ),
        ),
        total_tokens: 0,
      };
      if (!script.usage) {
        usage.total_tokens = usage.prompt_tokens + usage.completion_tokens;
      }

      const streamRequested = parsed.stream !== false;
      const completionId = `chatcmpl_${crypto.randomBytes(6).toString('hex')}`;
      const created = Math.floor(Date.now() / 1000);

      if (!streamRequested) {
        const normalizedToolCalls =
          toolCalls.length > 0
            ? toolCalls.map((tc, i) => ({
                id: tc.id ?? `call_${turnIndex}_${i}`,
                type: 'function',
                function: {
                  name: tc.name,
                  arguments:
                    typeof tc.arguments === 'string'
                      ? tc.arguments
                      : JSON.stringify(tc.arguments),
                },
              }))
            : undefined;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            id: completionId,
            object: 'chat.completion',
            created,
            model: captured.model,
            choices: [
              {
                index: 0,
                message: {
                  role: 'assistant',
                  content: contentChunks.join('') || null,
                  ...(reasoningChunks.length > 0
                    ? { reasoning_content: reasoningChunks.join('') }
                    : {}),
                  ...(normalizedToolCalls ? { tool_calls: normalizedToolCalls } : {}),
                },
                finish_reason: finishReason,
              },
            ],
            usage,
          }),
        );
        return;
      }

      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });

      const writeChunk = (payload: Record<string, unknown>) => {
        res.write(`data: ${JSON.stringify(payload)}\n\n`);
      };

      for (const rc of reasoningChunks) {
        if (!rc) continue;
        writeChunk({
          id: completionId,
          object: 'chat.completion.chunk',
          created,
          model: captured.model,
          choices: [{ index: 0, delta: { reasoning_content: rc }, finish_reason: null }],
        });
        if (script.chunkDelayMs) await sleep(script.chunkDelayMs);
      }

      if (toolCalls.length > 0) {
        writeChunk({
          id: completionId,
          object: 'chat.completion.chunk',
          created,
          model: captured.model,
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: toolCalls.map((tc, idx) => ({
                  index: idx,
                  id: tc.id ?? `call_${turnIndex}_${idx}`,
                  type: 'function',
                  function: {
                    name: tc.name,
                    arguments:
                      typeof tc.arguments === 'string'
                        ? tc.arguments
                        : JSON.stringify(tc.arguments),
                  },
                })),
              },
              finish_reason: null,
            },
          ],
        });
        if (script.chunkDelayMs) await sleep(script.chunkDelayMs);
      }

      for (const textChunk of contentChunks) {
        if (!textChunk) continue;
        writeChunk({
          id: completionId,
          object: 'chat.completion.chunk',
          created,
          model: captured.model,
          choices: [{ index: 0, delta: { content: textChunk }, finish_reason: null }],
        });
        if (script.chunkDelayMs) await sleep(script.chunkDelayMs);
      }

      writeChunk({
        id: completionId,
        object: 'chat.completion.chunk',
        created,
        model: captured.model,
        choices: [{ index: 0, delta: {}, finish_reason: finishReason }],
        usage,
      });
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: `Unknown Mock LLM route: ${method} ${cleanPath}` }));
  });

  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    throw new Error('Failed to bind Mock LLM server');
  }
  const url = `http://127.0.0.1:${addr.port}`;

  return {
    server,
    port: addr.port,
    url,
    baseUrl: `${url}/v1`,
    seenRequests,
    enqueue(handler, match) {
      queue.push({ handler, match, once: true });
    },
    addRule(rule) {
      rules.push(rule);
    },
    setDefaultHandler(handler) {
      defaultHandler = handler;
    },
    clearRequests() {
      seenRequests.length = 0;
      turnCounter = 0;
    },
    reset() {
      seenRequests.length = 0;
      queue.length = 0;
      rules.length = 0;
      turnCounter = 0;
      defaultHandler = initialDefault;
    },
    close() {
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}
