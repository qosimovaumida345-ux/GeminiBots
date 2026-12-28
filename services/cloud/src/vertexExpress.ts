import crypto from 'node:crypto';

export const VERTEX_EXPRESS_FALLBACK_MODELS = [
  'gemini-3.8-flash',
  'gemini-3.5-flash-lite',
  'gemini-2.5-flash',
  'gemini-2.5-flash-lite',
] as const;

// DeepDive uses a bounded list independent of ordinary chat and pinned models.
// Cache only explicit 404s, not quota, auth or transient network errors.
export const DEEPDIVE_FLASH = ['gemini-3.5-flash-lite', 'gemini-3.8-flash'] as const;
export const DEEPDIVE_STT_FLASH = ['gemini-3.5-flash-lite', 'gemini-3.8-flash'] as const;
const misses = new WeakMap<typeof fetch, Map<string, number>>();
export function missingFlash(transport: typeof fetch, path: string, model: string, remember = false) {
  let cache = misses.get(transport);
  if (!cache) { cache = new Map(); misses.set(transport, cache); }
  const id = path + '/' + model;
  if (remember) {
    if (cache.size >= 64) cache.clear();
    cache.set(id, Date.now() + 15 * 60_000);
  }
  if ((cache.get(id) ?? 0) > Date.now()) return true;
  cache.delete(id);
  return false;
}

export function isVertexExpressKey(key: string): boolean {
  return String(key || '').trim().startsWith('AQ.');
}

export function buildGeminiGenerateContentUrl(
  model: string,
  apiKey: string,
  opts?: { stream?: boolean; env?: NodeJS.ProcessEnv },
): string {
  const env = opts?.env ?? process.env;
  const method = opts?.stream ? 'streamGenerateContent?alt=sse' : 'generateContent';
  const encodedModel = encodeURIComponent(model.trim());
  if (isVertexExpressKey(apiKey)) {
    const base = (env.VERTEX_EXPRESS_BASE_URL || 'https://aiplatform.googleapis.com')
      .trim()
      .replace(/\/+$/, '');
    return `${base}/v1/publishers/google/models/${encodedModel}:${method}`;
  }
  const base = (env.GEMINI_API_BASE_URL || 'https://generativelanguage.googleapis.com')
    .trim()
    .replace(/\/+$/, '');
  return `${base}/v1beta/models/${encodedModel}:${method}`;
}

function sanitizeJsonSchemaForGemini(node: unknown): unknown {
  if (Array.isArray(node)) {
    return node.map((item) => sanitizeJsonSchemaForGemini(item));
  }
  if (!node || typeof node !== 'object') {
    return node;
  }
  const src = node as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(src)) {
    if (k === '$schema' || k === 'additionalProperties' || k === 'default' || k === '$defs') {
      continue;
    }
    if (k === 'const') {
      out.enum = [v];
      continue;
    }
    if (k === 'properties' && v && typeof v === 'object' && !Array.isArray(v)) {
      const props: Record<string, unknown> = {};
      for (const [pk, pv] of Object.entries(v as Record<string, unknown>)) {
        props[pk] = sanitizeJsonSchemaForGemini(pv);
      }
      out.properties = props;
      continue;
    }
    out[k] = sanitizeJsonSchemaForGemini(v);
  }
  return out;
}

function parseDataUrlImage(rawUrl: string): { mimeType: string; data: string } | null {
  const m = /^data:([^;,]+);base64,(.+)$/i.exec(rawUrl.trim());
  if (!m) return null;
  const mimeType = m[1].trim() || 'image/jpeg';
  const data = m[2].trim();
  if (!data) return null;
  return { mimeType, data };
}

function extractTextFromContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const pieces: string[] = [];
  for (const part of content) {
    if (typeof part === 'string') {
      pieces.push(part);
    } else if (part && typeof part === 'object' && (part as any).type === 'text') {
      const txt = (part as any).text;
      if (typeof txt === 'string') pieces.push(txt);
    }
  }
  return pieces.join('\n');
}

function safeParseJsonObject(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return {};
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
      return { value: parsed };
    } catch {
      return { raw: trimmed };
    }
  }
  return {};
}

type GeminiContent = { role: 'user' | 'model'; parts: Array<Record<string, unknown>> };

function pushMergedContent(contents: GeminiContent[], role: 'user' | 'model', parts: Array<Record<string, unknown>>): void {
  if (parts.length === 0) return;
  const prev = contents[contents.length - 1];
  if (prev && prev.role === role) {
    prev.parts.push(...parts);
  } else {
    contents.push({ role, parts: [...parts] });
  }
}

export function defaultFastThinkingConfig(model?: string): Record<string, unknown> {
  const m = (model || '').trim().toLowerCase();
  if (m.includes('2.5-pro')) {
    // Gemini 2.5 Pro cannot disable thinking completely; 128 is the minimum supported thinkingBudget.
    return { thinkingBudget: 128 };
  }
  if (m.includes('2.5-flash')) {
    // Covers both gemini-2.5-flash and gemini-2.5-flash-lite (2.5 uses thinkingBudget, not thinkingLevel).
    return { thinkingBudget: 0 };
  }
  if (m.includes('flash-lite') || !m) {
    return { thinkingLevel: 'MINIMAL' };
  }
  if (m.startsWith('gemini-3.')) {
    // gemini-3.8-flash rejects MINIMAL with HTTP 400 and falls back to MEDIUM if stripped.
    return { thinkingLevel: 'LOW' };
  }
  return { thinkingLevel: 'MINIMAL' };
}

export interface GeminiThinkingMapResult {
  config: Record<string, unknown> | null;
  applied: string | null;
  status: 'applied' | 'mapped' | 'unsupported';
}

export function resolveGeminiThinkingConfig(
  model: string | undefined,
  effort: string | undefined,
  deepdive = false,
): GeminiThinkingMapResult {
  const m = (model || '').trim().toLowerCase();
  const eff = (effort || '').trim().toLowerCase();
  const isGemini25Pro = m.includes('2.5-pro');
  const isGemini3Or4 = m.startsWith('gemini-3.') || m.startsWith('gemini-4.');
  const isGemini25 = m.includes('2.5-flash') || isGemini25Pro;
  const supportsThinking = isGemini3Or4 || isGemini25 || m.includes('thinking') || !m;
  if (!supportsThinking) {
    return { config: null, applied: null, status: 'unsupported' };
  }
  if (deepdive || eff === 'off') {
    return {
      config: defaultFastThinkingConfig(m),
      applied: 'off',
      status: 'applied',
    };
  }
  if (!eff) {
    return { config: null, applied: null, status: 'unsupported' };
  }
  if (isGemini3Or4) {
    const levelMap: Record<string, { level: string; status: 'applied' | 'mapped' }> = {
      low: { level: 'LOW', status: 'applied' },
      medium: { level: 'MEDIUM', status: 'applied' },
      high: { level: 'HIGH', status: 'applied' },
      xhigh: { level: 'HIGH', status: 'mapped' },
      max: { level: 'HIGH', status: 'mapped' },
      adaptive: { level: 'MEDIUM', status: 'mapped' },
    };
    const chosen = levelMap[eff];
    if (!chosen) return { config: null, applied: null, status: 'unsupported' };
    return {
      config: { thinkingLevel: chosen.level },
      applied: chosen.level.toLowerCase(),
      status: chosen.status,
    };
  }
  const budgetMap: Record<string, { budget: number; applied: string; status: 'applied' | 'mapped' }> = {
    low: { budget: 1024, applied: 'low', status: 'applied' },
    medium: { budget: 8192, applied: 'medium', status: 'applied' },
    high: { budget: 16384, applied: 'high', status: 'applied' },
    xhigh: { budget: 24576, applied: 'xhigh', status: 'mapped' },
    max: { budget: 24576, applied: 'max', status: 'mapped' },
    adaptive: { budget: 8192, applied: 'medium', status: 'mapped' },
  };
  const chosen = budgetMap[eff];
  if (!chosen) return { config: null, applied: null, status: 'unsupported' };
  return {
    config: { thinkingBudget: chosen.budget },
    applied: chosen.applied,
    status: chosen.status,
  };
}

export function openAiChatBodyToGeminiGenerateContent(
  body: Record<string, unknown>,
  opts?: { model?: string },
): Record<string, unknown> {
  const messages = Array.isArray(body.messages) ? (body.messages as Array<Record<string, unknown>>) : [];
  const systemTexts: string[] = [];
  const contents: GeminiContent[] = [];
  const toolCallIdToName = new Map<string, string>();

  for (const msg of messages) {
    if (!msg || typeof msg !== 'object') continue;
    const role = String(msg.role || '').trim().toLowerCase();

    if (role === 'system' || role === 'developer') {
      const text = extractTextFromContent(msg.content).trim();
      if (text) systemTexts.push(text);
      continue;
    }

    if (role === 'tool') {
      const callId = typeof msg.tool_call_id === 'string' ? msg.tool_call_id : '';
      const fnName =
        (typeof msg.name === 'string' && msg.name.trim()) ||
        (callId && toolCallIdToName.get(callId)) ||
        'tool';
      const responsePayload =
        typeof msg.content === 'string'
          ? safeParseJsonObject(msg.content)
          : { result: extractTextFromContent(msg.content) };
      pushMergedContent(contents, 'user', [
        {
          functionResponse: {
            name: fnName,
            response: responsePayload,
          },
        },
      ]);
      continue;
    }

    if (role === 'assistant') {
      const parts: Array<Record<string, unknown>> = [];
      const text = extractTextFromContent(msg.content);
      if (text) parts.push({ text });
      if (Array.isArray(msg.tool_calls)) {
        for (const tc of msg.tool_calls as Array<Record<string, any>>) {
          const fnName = typeof tc?.function?.name === 'string' ? tc.function.name.trim() : '';
          if (!fnName) continue;
          if (typeof tc.id === 'string' && tc.id) {
            toolCallIdToName.set(tc.id, fnName);
          }
          parts.push({
            functionCall: {
              name: fnName,
              args: safeParseJsonObject(tc.function?.arguments),
            },
          });
        }
      }
      pushMergedContent(contents, 'model', parts);
      continue;
    }

    // Default / user message
    const parts: Array<Record<string, unknown>> = [];
    if (typeof msg.content === 'string') {
      if (msg.content.length > 0) parts.push({ text: msg.content });
    } else if (Array.isArray(msg.content)) {
      for (const rawItem of msg.content as Array<unknown>) {
        if (typeof rawItem === 'string') {
          if (rawItem.length > 0) parts.push({ text: rawItem });
          continue;
        }
        if (!rawItem || typeof rawItem !== 'object') continue;
        const item = rawItem as Record<string, any>;
        if (item.type === 'text' && typeof item.text === 'string' && item.text.length > 0) {
          parts.push({ text: item.text });
        } else if (item.type === 'image_url') {
          const rawUrl = typeof item.image_url === 'string' ? item.image_url : item.image_url?.url;
          if (typeof rawUrl === 'string') {
            const parsed = parseDataUrlImage(rawUrl);
            if (parsed) {
              parts.push({ inlineData: parsed });
            }
          }
        }
      }
    }
    pushMergedContent(contents, 'user', parts);
  }

  const out: Record<string, unknown> = {
    contents: contents.length > 0 ? contents : [{ role: 'user', parts: [{ text: '' }] }],
  };

  if (systemTexts.length > 0) {
    out.systemInstruction = {
      parts: [{ text: systemTexts.join('\n\n') }],
    };
  }

  if (Array.isArray(body.tools) && body.tools.length > 0) {
    const functionDeclarations: Array<Record<string, unknown>> = [];
    for (const tool of body.tools as Array<Record<string, any>>) {
      if (!tool || typeof tool !== 'object' || tool.type !== 'function' || !tool.function?.name) {
        continue;
      }
      const decl: Record<string, unknown> = {
        name: String(tool.function.name),
      };
      if (typeof tool.function.description === 'string' && tool.function.description.trim()) {
        decl.description = tool.function.description;
      }
      if (tool.function.parameters && typeof tool.function.parameters === 'object') {
        decl.parameters = sanitizeJsonSchemaForGemini(tool.function.parameters);
      }
      functionDeclarations.push(decl);
    }
    if (functionDeclarations.length > 0) {
      out.tools = [{ functionDeclarations }];
    }
  }

  if (body.tool_choice !== undefined && body.tool_choice !== null) {
    if (body.tool_choice === 'none') {
      out.toolConfig = { functionCallingConfig: { mode: 'NONE' } };
    } else if (body.tool_choice === 'required') {
      out.toolConfig = { functionCallingConfig: { mode: 'ANY' } };
    } else if (body.tool_choice === 'auto') {
      out.toolConfig = { functionCallingConfig: { mode: 'AUTO' } };
    } else if (
      typeof body.tool_choice === 'object' &&
      (body.tool_choice as any).type === 'function' &&
      typeof (body.tool_choice as any).function?.name === 'string'
    ) {
      out.toolConfig = {
        functionCallingConfig: {
          mode: 'ANY',
          allowedFunctionNames: [(body.tool_choice as any).function.name],
        },
      };
    }
  }

  const generationConfig: Record<string, unknown> = {};
  if (typeof body.temperature === 'number' && Number.isFinite(body.temperature)) {
    generationConfig.temperature = body.temperature;
  }
  if (typeof body.top_p === 'number' && Number.isFinite(body.top_p)) {
    generationConfig.topP = body.top_p;
  }
  if (typeof body.max_tokens === 'number' && Number.isFinite(body.max_tokens) && body.max_tokens > 0) {
    generationConfig.maxOutputTokens = Math.floor(body.max_tokens);
  }
  if (typeof body.stop === 'string' && body.stop.length > 0) {
    generationConfig.stopSequences = [body.stop];
  } else if (Array.isArray(body.stop)) {
    const stops = body.stop.filter((s): s is string => typeof s === 'string' && s.length > 0);
    if (stops.length > 0) generationConfig.stopSequences = stops;
  }
  if (generationConfig.thinkingConfig === undefined) {
    const resolvedThinking = resolveGeminiThinkingConfig(
      opts?.model ?? (typeof body.model === 'string' ? body.model : undefined),
      typeof body.reasoning_effort === 'string' ? body.reasoning_effort : undefined,
      body.deepdive === true,
    );
    if (resolvedThinking.config) {
      generationConfig.thinkingConfig = resolvedThinking.config;
    }
  }
  if (Object.keys(generationConfig).length > 0) {
    out.generationConfig = generationConfig;
  }

  return out;
}

function mapGeminiFinishReason(rawReason: unknown, hasToolCalls: boolean): string {
  if (hasToolCalls) return 'tool_calls';
  const r = String(rawReason || '').trim().toUpperCase();
  if (r === 'MAX_TOKENS') return 'length';
  if (r === 'SAFETY' || r === 'RECITATION' || r === 'BLOCKLIST' || r === 'PROHIBITED_CONTENT') {
    return 'content_filter';
  }
  return 'stop';
}

function mapGeminiUsage(usageMetadata: any): Record<string, unknown> | undefined {
  if (!usageMetadata || typeof usageMetadata !== 'object') return undefined;
  const prompt = Number(usageMetadata.promptTokenCount ?? 0);
  const completion = Number(usageMetadata.candidatesTokenCount ?? 0);
  const total = Number(usageMetadata.totalTokenCount ?? prompt + completion);
  const cached = Number(usageMetadata.cachedContentTokenCount ?? 0);
  const usage: Record<string, unknown> = {
    prompt_tokens: Number.isFinite(prompt) ? prompt : 0,
    completion_tokens: Number.isFinite(completion) ? completion : 0,
    total_tokens: Number.isFinite(total) ? total : 0,
  };
  if (Number.isFinite(cached) && cached > 0) {
    usage.cached_tokens = cached;
    usage.prompt_tokens_details = { cached_tokens: cached };
  }
  return usage;
}

export function geminiGenerateContentToOpenAiJson(
  geminiJson: any,
  model: string,
): Record<string, unknown> {
  if (geminiJson?.error) {
    return { error: geminiJson.error };
  }
  const candidate = geminiJson?.candidates?.[0];
  const parts = Array.isArray(candidate?.content?.parts) ? candidate.content.parts : [];
  const textParts: string[] = [];
  const reasoningParts: string[] = [];
  const toolCalls: Array<Record<string, unknown>> = [];

  for (const part of parts) {
    if (!part || typeof part !== 'object') continue;
    if (part.thought === true && typeof part.text === 'string') {
      reasoningParts.push(part.text);
    } else if (typeof part.text === 'string') {
      textParts.push(part.text);
    } else if (part.functionCall && typeof part.functionCall.name === 'string') {
      toolCalls.push({
        id: `call_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`,
        type: 'function',
        function: {
          name: part.functionCall.name,
          arguments: JSON.stringify(part.functionCall.args ?? {}),
        },
      });
    }
  }

  const message: Record<string, unknown> = {
    role: 'assistant',
    content: textParts.length > 0 ? textParts.join('') : toolCalls.length > 0 ? null : '',
  };
  if (reasoningParts.length > 0) {
    message.reasoning_content = reasoningParts.join('');
  }
  if (toolCalls.length > 0) {
    message.tool_calls = toolCalls;
  }

  const usage = mapGeminiUsage(geminiJson?.usageMetadata);
  return {
    id: `chatcmpl_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`,
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [
      {
        index: 0,
        message,
        finish_reason: mapGeminiFinishReason(candidate?.finishReason, toolCalls.length > 0),
      },
    ],
    ...(usage ? { usage } : {}),
  };
}

export function createVertexSseToOpenAiResponse(vertexResp: Response, model: string): Response {
  const ct = (vertexResp.headers.get('content-type') || '').toLowerCase();
  if (!vertexResp.body || ct.includes('text/html')) {
    return vertexResp;
  }

  const completionId = `chatcmpl_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
  const created = Math.floor(Date.now() / 1000);
  const encoder = new TextEncoder();
  const decoder = new TextDecoder('utf-8');
  const reader = vertexResp.body.getReader();

  let buffer = '';
  let toolIndex = 0;
  let sawAnyToolCall = false;
  let lastFinishReason: string | null = null;
  let lastUsage: Record<string, unknown> | undefined;

  const emitChunk = (
    controller: ReadableStreamDefaultController<Uint8Array>,
    delta: Record<string, unknown>,
    finishReason: string | null = null,
    usage?: Record<string, unknown>,
  ) => {
    const chunk: Record<string, unknown> = {
      id: completionId,
      object: 'chat.completion.chunk',
      created,
      model,
      choices: [{ index: 0, delta, finish_reason: finishReason }],
      ...(usage ? { usage } : {}),
    };
    controller.enqueue(encoder.encode(`data: ${JSON.stringify(chunk)}\n\n`));
  };

  const handleSseLine = (
    rawLine: string,
    controller: ReadableStreamDefaultController<Uint8Array>,
  ) => {
    const line = rawLine.trim();
    if (!line.startsWith('data:')) return;
    const dataStr = line.slice(5).trim();
    if (!dataStr || dataStr === '[DONE]') return;

    let parsed: any;
    try {
      parsed = JSON.parse(dataStr);
    } catch {
      return;
    }
    if (parsed?.error) {
      controller.enqueue(encoder.encode(`data: ${JSON.stringify({ error: parsed.error })}\n\n`));
      return;
    }
    const usage = mapGeminiUsage(parsed?.usageMetadata);
    if (usage) lastUsage = usage;

    const candidate = parsed?.candidates?.[0];
    if (candidate?.finishReason) {
      lastFinishReason = String(candidate.finishReason);
    }
    const parts = Array.isArray(candidate?.content?.parts) ? candidate.content.parts : [];
    for (const part of parts) {
      if (!part || typeof part !== 'object') continue;
      if (part.thought === true && typeof part.text === 'string' && part.text.length > 0) {
        emitChunk(controller, { reasoning_content: part.text });
      } else if (typeof part.text === 'string' && part.text.length > 0) {
        emitChunk(controller, { content: part.text });
      } else if (part.functionCall && typeof part.functionCall.name === 'string') {
        sawAnyToolCall = true;
        const idx = toolIndex++;
        emitChunk(controller, {
          tool_calls: [
            {
              index: idx,
              id: `call_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`,
              type: 'function',
              function: {
                name: part.functionCall.name,
                arguments: JSON.stringify(part.functionCall.args ?? {}),
              },
            },
          ],
        });
      }
    }
  };

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          let nlIdx = buffer.indexOf('\n');
          while (nlIdx !== -1) {
            const line = buffer.slice(0, nlIdx);
            buffer = buffer.slice(nlIdx + 1);
            handleSseLine(line, controller);
            nlIdx = buffer.indexOf('\n');
          }
        }
        buffer += decoder.decode();
        if (buffer.trim().length > 0) {
          handleSseLine(buffer, controller);
        }
        if (lastFinishReason || sawAnyToolCall || lastUsage) {
          emitChunk(
            controller,
            {},
            mapGeminiFinishReason(lastFinishReason, sawAnyToolCall),
            lastUsage,
          );
        }
        controller.enqueue(encoder.encode('data: [DONE]\n\n'));
        controller.close();
      } catch (err) {
        controller.error(err);
      }
    },
    cancel(reason) {
      return reader.cancel(reason);
    },
  });

  return new Response(stream, {
    status: vertexResp.status,
    statusText: vertexResp.statusText,
    headers: { 'Content-Type': 'text/event-stream; charset=utf-8' },
  });
}
