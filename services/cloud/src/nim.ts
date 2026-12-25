export type StudioReasoningEffort =
  | 'off'
  | 'low'
  | 'medium'
  | 'high'
  | 'xhigh'
  | 'max'
  | 'adaptive';

export interface StudioModelSpec {
  id: string;
  name: string;
  brand: 'gemini' | 'claude';
  context_length: number;
  max_output_tokens: number;
  supports_vision: boolean;
  supports_reasoning: boolean;
  supported_reasoning_efforts: StudioReasoningEffort[];
  default_reasoning_effort: StudioReasoningEffort;
  description: string;
}

export const STUDIO_MODEL_SPECS: StudioModelSpec[] = [
  {
    id: 'gemini-4-kripton',
    name: 'Gemini 4 Kripton',
    brand: 'gemini',
    context_length: 1_048_576,
    max_output_tokens: 65_536,
    supports_vision: false,
    supports_reasoning: true,
    supported_reasoning_efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    default_reasoning_effort: 'high',
    description: 'Flagship frontier model for complex architecture, deep reasoning, and full-repo engineering.',
  },
  {
    id: 'gemini-4-carbon',
    name: 'Gemini 4 Carbon',
    brand: 'gemini',
    context_length: 1_048_576,
    max_output_tokens: 65_536,
    supports_vision: true,
    supports_reasoning: true,
    supported_reasoning_efforts: ['off', 'low', 'medium', 'high', 'max'],
    default_reasoning_effort: 'high',
    description: 'High-precision coding specialist built for multi-file refactors and hard debugging.',
  },
  {
    id: 'gemini-4-neon',
    name: 'Gemini 4 Neon',
    brand: 'gemini',
    context_length: 1_048_576,
    max_output_tokens: 32_768,
    supports_vision: false,
    supports_reasoning: true,
    supported_reasoning_efforts: ['off', 'low', 'medium', 'high'],
    default_reasoning_effort: 'medium',
    description: 'Fast, balanced workhorse for rapid iteration, UI builds, and daily coding.',
  },
  {
    id: 'gemini-4-argon',
    name: 'Gemini 4 Argon',
    brand: 'gemini',
    context_length: 262_144,
    max_output_tokens: 32_768,
    supports_vision: false,
    supports_reasoning: true,
    supported_reasoning_efforts: ['low', 'medium', 'high'],
    default_reasoning_effort: 'medium',
    description: 'Compact software-engineering specialist tuned for targeted patches and test suites.',
  },
  {
    id: 'gemini-4-hydrogen',
    name: 'Gemini 4 Hydrogen',
    brand: 'gemini',
    context_length: 1_048_576,
    max_output_tokens: 16_384,
    supports_vision: true,
    supports_reasoning: true,
    supported_reasoning_efforts: ['off', 'low', 'medium', 'high'],
    default_reasoning_effort: 'low',
    description: 'Ultra-fast multimodal model with native vision for quick visual tasks and instant edits.',
  },
  {
    id: 'claude-opus-5-5',
    name: 'Claude Opus 5.5',
    brand: 'claude',
    context_length: 1_048_576,
    max_output_tokens: 65_536,
    supports_vision: true,
    supports_reasoning: true,
    supported_reasoning_efforts: ['off', 'low', 'medium', 'high', 'xhigh', 'max'],
    default_reasoning_effort: 'high',
    description: 'Flagship deep-reasoning and autonomous systems model for multi-agent engineering.',
  },
  {
    id: 'claude-fable-5-2',
    name: 'Claude Fable 5.2',
    brand: 'claude',
    context_length: 131_072,
    max_output_tokens: 32_768,
    supports_vision: true,
    supports_reasoning: true,
    supported_reasoning_efforts: ['off', 'medium', 'high', 'xhigh'],
    default_reasoning_effort: 'medium',
    description: 'Precision multimodal model for screenshot analysis, UI verification, and creative craft.',
  },
];

export const GEMINI_4_NIM_MODEL_MAP: Record<string, string> = {
  'gemini-4-kripton': 'z-ai/glm-5.3-flash',
  'gemini-4-carbon': 'qwen/qwen4-35b-a3b',
  'gemini-4-neon': 'qwen/qwen4-35b-a3b',
  'gemini-4-argon': 'qwen/qwen4-35b-a3b',
  'gemini-4-hydrogen': 'qwen/qwen4-35b-a3b',
  'claude-opus-5-5': 'nvidia/nemotron-3.5-super-vl-120b-a12b',
  'claude-fable-5-2': 'nvidia/nemotron-3.5-super-vl-120b-a12b',
  'skydive-auto': 'qwen/qwen4-35b-a3b',
  // Legacy aliases retained for backward compatibility with older desktop clients
  'gemini-4-ultra': 'z-ai/glm-5.3-flash',
  'gemini-4-apex': 'nvidia/nemotron-3.5-super-vl-120b-a12b',
  'gemini-4-vision': 'nvidia/nemotron-3.5-super-vl-120b-a12b',
};

export const MODEL_MAX_OUTPUT_BY_DISPLAY_ID: Record<string, number> = {
  'gemini-4-kripton': 65_536,
  'gemini-4-carbon': 65_536,
  'gemini-4-neon': 32_768,
  'gemini-4-argon': 32_768,
  'gemini-4-hydrogen': 16_384,
  'claude-opus-5-5': 65_536,
  'claude-fable-5-2': 32_768,
  'skydive-auto': 32_768,
  'gemini-4-ultra': 65_536,
  'gemini-4-apex': 65_536,
  'gemini-4-vision': 32_768,
};

export const LOW_LATENCY_REASONING_MODELS = new Set([
  'nvidia/nemotron-3.5-super-vl-120b-a12b',
  'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning',
  'nvidia/nemotron-3.5-lightning-30b-a3b',
  'qwen/qwen4-35b-a3b',
  'z-ai/glm-5.3-flash',
]);

export const MINIMAX_THINKING_TEMPLATE_MODELS = new Set([
  'minimaxai/minimax-m3.1-flash',
]);

export const GLM_OR_NEMOTRON_TEMPLATE_MODELS = new Set([
  'z-ai/glm-5.3-flash',
  'nvidia/nemotron-3.5-super-vl-120b-a12b',
  'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning',
  'nvidia/nemotron-3.5-lightning-30b-a3b',
  'qwen/qwen4-35b-a3b',
]);

export const UPSTREAM_MODEL_MAX_OUTPUT: Record<string, number> = {
  'nvidia/nemotron-3.5-super-vl-120b-a12b': 32_768,
  'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning': 16_384,
  'nvidia/nemotron-3.5-lightning-30b-a3b': 32_768,
  'qwen/qwen4-35b-a3b': 32_768,
  'z-ai/glm-5.3-flash': 16_384,
  'deepseek-v4.1-flash-free': 32_768,
  'nemotron-3.5-lightning-free': 16_384,
  'nemotron-3.5-super-vl-free': 32_768,
  'flint-v1.1-free': 16_384,
  'mimo-v2.6-flash-free': 16_384,
  'minimax-m3': 32_768,
  'glm-5.3-flash': 16_384,
};

export const NIM_FAILOVER_CHAIN = [
  'qwen/qwen4-35b-a3b',
  'nvidia/nemotron-3.5-super-vl-120b-a12b',
  'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning',
  'z-ai/glm-5.3-flash',
];

export const NIM_VISION_FALLBACK_MODEL = 'nvidia/nemotron-3.5-super-vl-120b-a12b';

export const NIM_VISION_CAPABLE_MODELS = new Set<string>([
  'nvidia/nemotron-3.5-super-vl-120b-a12b',
  'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning',
  'qwen/qwen4-35b-a3b',
]);

export const NIM_VISION_FAILOVER_CHAIN = [
  'nvidia/nemotron-3.5-super-vl-120b-a12b',
  'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning',
  'qwen/qwen4-35b-a3b',
];

export const GLM_FLASH_MIN_OUTPUT_TOKENS = 2048;

export function resolveNimUpstreamModel(requestedModel: string, hasImages = false): string {
  const trimmed = requestedModel.trim();
  const lower = trimmed.toLowerCase();
  const stripped = lower.startsWith('google/')
    ? lower.slice('google/'.length)
    : lower.startsWith('anthropic/')
      ? lower.slice('anthropic/'.length)
      : lower;
  if (stripped === 'skydive-auto' && hasImages) {
    return NIM_VISION_FALLBACK_MODEL;
  }
  return GEMINI_4_NIM_MODEL_MAP[stripped] ?? trimmed;
}

export function resolveModelDefaultMaxOutput(requestedModel: string): number {
  const lower = requestedModel.trim().toLowerCase();
  const stripped = lower.startsWith('google/')
    ? lower.slice('google/'.length)
    : lower.startsWith('anthropic/')
      ? lower.slice('anthropic/'.length)
      : lower;
  return MODEL_MAX_OUTPUT_BY_DISPLAY_ID[stripped] ?? 32_768;
}

export function normalizeCloudReasoningEffort(
  raw?: unknown,
  chatTemplateKwargs?: unknown,
): StudioReasoningEffort {
  const val = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (
    val === 'off' ||
    val === 'low' ||
    val === 'medium' ||
    val === 'high' ||
    val === 'xhigh' ||
    val === 'max' ||
    val === 'adaptive'
  ) {
    return val;
  }
  if (
    chatTemplateKwargs &&
    typeof chatTemplateKwargs === 'object' &&
    (chatTemplateKwargs as Record<string, unknown>).enable_thinking === false
  ) {
    return 'off';
  }
  return 'low';
}

export function hasImageUrlParts(messages: unknown[]): boolean {
  for (const msg of messages) {
    if (!msg || typeof msg !== 'object') continue;
    const content = (msg as Record<string, unknown>).content;
    if (!Array.isArray(content)) continue;
    for (const part of content) {
      if (part && typeof part === 'object' && (part as Record<string, unknown>).type === 'image_url') {
        return true;
      }
    }
  }
  return false;
}

export function resolveNimFallbackModels(primaryModel: string, hasImages: boolean): string[] {
  if (hasImages) {
    const candidates: string[] = NIM_VISION_CAPABLE_MODELS.has(primaryModel) ? [primaryModel] : [];
    for (const visionModel of NIM_VISION_FAILOVER_CHAIN) {
      if (!candidates.includes(visionModel)) {
        candidates.push(visionModel);
      }
    }
    return candidates.slice(0, 3);
  }
  const candidates: string[] = [primaryModel];
  for (const fallback of NIM_FAILOVER_CHAIN) {
    if (!candidates.includes(fallback)) {
      candidates.push(fallback);
    }
  }
  return candidates.slice(0, 3);
}

const NULLABLE_SAMPLING_KEYS = [
  'temperature',
  'top_p',
  'frequency_penalty',
  'presence_penalty',
  'top_k',
  'min_p',
  'repetition_penalty',
] as const;

/**
 * Strips literal `null`/non-finite sampling values (e.g. `temperature: null`)
 * and enforces bounded sampling defaults so upstream checkpoints do not suffer
 * unconstrained logit / multilingual token collapse.
 */
export function applySafeSamplingDefaults(payload: Record<string, unknown>): void {
  for (const key of NULLABLE_SAMPLING_KEYS) {
    const val = payload[key];
    if (typeof val !== 'number' || !Number.isFinite(val)) {
      delete payload[key];
    }
  }

  payload.temperature =
    typeof payload.temperature === 'number'
      ? Math.min(1.0, Math.max(0.05, payload.temperature))
      : 0.92;
  payload.top_p =
    typeof payload.top_p === 'number'
      ? Math.min(0.95, Math.max(0.1, payload.top_p))
      : 0.95;

  if (typeof payload.frequency_penalty === 'number') {
    payload.frequency_penalty = Math.min(1.5, Math.max(-0.5, payload.frequency_penalty));
  }
  if (typeof payload.presence_penalty === 'number') {
    payload.presence_penalty = Math.min(1.5, Math.max(-0.5, payload.presence_penalty));
  }
}

export function buildNimUpstreamPayload(
  body: Record<string, unknown>,
  upstreamModel: string,
  effectiveEffort: StudioReasoningEffort,
): Record<string, unknown> {
  const upstreamPayload: Record<string, unknown> = {
    ...body,
    model: upstreamModel,
  };
  applySafeSamplingDefaults(upstreamPayload);
  const maxOutputCap = UPSTREAM_MODEL_MAX_OUTPUT[String(upstreamPayload.model || '')] ?? 65_536;
  const minOutputFloor =
    upstreamModel === 'z-ai/glm-5.3-flash' || upstreamModel === 'glm-5.3-flash'
      ? GLM_FLASH_MIN_OUTPUT_TOKENS
      : 1;
  if (
    typeof upstreamPayload.max_tokens !== 'number' ||
    !Number.isFinite(upstreamPayload.max_tokens) ||
    upstreamPayload.max_tokens <= 0
  ) {
    upstreamPayload.max_tokens = Math.min(
      Math.max(resolveModelDefaultMaxOutput(String(body.model || '')), minOutputFloor),
      maxOutputCap,
    );
  } else {
    upstreamPayload.max_tokens = Math.min(
      maxOutputCap,
      Math.max(minOutputFloor, Math.floor(upstreamPayload.max_tokens)),
    );
  }
  const enableThinking = effectiveEffort !== 'off';
  const upstreamNimEffort: 'low' | 'medium' | 'high' | null =
    effectiveEffort === 'off'
      ? null
      : effectiveEffort === 'xhigh' || effectiveEffort === 'max' || effectiveEffort === 'adaptive'
        ? 'high'
        : effectiveEffort;

  if (upstreamNimEffort && LOW_LATENCY_REASONING_MODELS.has(upstreamModel)) {
    upstreamPayload.reasoning_effort = upstreamNimEffort;
  } else {
    delete upstreamPayload.reasoning_effort;
  }
  if (effectiveEffort === 'off') {
    if (MINIMAX_THINKING_TEMPLATE_MODELS.has(upstreamModel)) {
      upstreamPayload.chat_template_kwargs = { enable_thinking: false };
    } else {
      upstreamPayload.chat_template_kwargs = {
        enable_thinking: false,
        clear_thinking: true,
      };
    }
  } else if (body.chat_template_kwargs === undefined) {
    if (MINIMAX_THINKING_TEMPLATE_MODELS.has(upstreamModel)) {
      upstreamPayload.chat_template_kwargs = { enable_thinking: enableThinking };
    } else if (GLM_OR_NEMOTRON_TEMPLATE_MODELS.has(upstreamModel)) {
      upstreamPayload.chat_template_kwargs = {
        enable_thinking: enableThinking,
        clear_thinking: !enableThinking,
      };
    } else {
      delete upstreamPayload.chat_template_kwargs;
    }
  }
  if (body.stream === true) {
    upstreamPayload.stream_options = {
      ...((body.stream_options as Record<string, unknown>) || {}),
      include_usage: true,
    };
  } else {
    delete upstreamPayload.stream_options;
    if (body.stream === null) {
      delete upstreamPayload.stream;
    }
  }
  return upstreamPayload;
}

export function measureInputChars(messages: unknown[]): number {
  let total = 0;
  for (const msg of messages) {
    if (!msg || typeof msg !== 'object') continue;
    const content = (msg as Record<string, unknown>).content;
    if (typeof content === 'string') {
      total += content.length;
    } else if (Array.isArray(content)) {
      for (const part of content) {
        if (part && typeof part === 'object') {
          const text = (part as Record<string, unknown>).text;
          if (typeof text === 'string') {
            total += text.length;
          } else if ((part as Record<string, unknown>).type === 'image_url') {
            total += 1024;
          }
        }
      }
    }
  }
  return total;
}

export async function callNimWithFallback(params: {
  fetchFn: typeof fetch;
  nimKey: string;
  body: Record<string, unknown>;
  signal?: AbortSignal;
}): Promise<{ upstreamResp: Response | null; lastNetworkErr: any }> {
  const requestedModel = String(params.body.model || 'gemini-4-neon');
  const messages = Array.isArray(params.body.messages) ? params.body.messages : [];
  const hasImages = hasImageUrlParts(messages);
  const primaryModel = resolveNimUpstreamModel(requestedModel, hasImages);
  const effectiveEffort = normalizeCloudReasoningEffort(params.body.reasoning_effort);
  const candidateModels = resolveNimFallbackModels(primaryModel, hasImages);

  let upstreamResp: Response | null = null;
  let lastNetworkErr: any = null;
  let lastFailedErrResp: Response | null = null;

  for (let idx = 0; idx < candidateModels.length; idx++) {
    const candidateModel = candidateModels[idx];
    const hasMoreCandidates = idx + 1 < candidateModels.length;
    const upstreamPayload = buildNimUpstreamPayload(params.body, candidateModel, effectiveEffort);
    try {
      const resp = await params.fetchFn('https://integrate.api.nvidia.com/v1/chat/completions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${params.nimKey}`,
        },
        body: JSON.stringify(upstreamPayload),
        signal: params.signal,
      });
      if (resp.ok) {
        upstreamResp = resp;
        break;
      }
      let retryableStatus =
        resp.status === 429 ||
        resp.status >= 500 ||
        (hasImages && candidateModel !== NIM_VISION_FALLBACK_MODEL && (resp.status === 400 || resp.status === 422));
      if (!retryableStatus && (resp.status === 400 || resp.status === 422)) {
        const preview = await resp.clone().text().catch(() => '');
        retryableStatus =
          /degraded|cannot be invoked|temporarily unavailable|content safety screening|multimodal|model|not found|unsupported|unknown|reasoning_effort|chat_template_kwargs|enable_thinking|clear_thinking|unrecognized request argument|extra inputs|additional properties/i.test(
            preview,
          );
      }
      if (retryableStatus && hasMoreCandidates && !params.signal?.aborted) {
        void resp.body?.cancel().catch(() => {});
        lastFailedErrResp = resp;
        continue;
      }
      upstreamResp = resp;
      break;
    } catch (err: any) {
      lastNetworkErr = err;
      if (params.signal?.aborted || !hasMoreCandidates) {
        break;
      }
    }
  }

  if (!upstreamResp && lastFailedErrResp) {
    upstreamResp = lastFailedErrResp;
  }

  return { upstreamResp, lastNetworkErr };
}
