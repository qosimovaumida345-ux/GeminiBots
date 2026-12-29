export type DeepDiveOrbState = 'idle' | 'listening' | 'model' | 'action';
export type DeepDiveAnnotationKind = 'answer' | 'label' | 'box' | 'circle' | 'line' | 'arrow' | 'pointer';
export type DeepDiveAnnotationRegion = 'top' | 'middle' | 'bottom' | 'left' | 'right';

export interface DeepDiveAnnotation {
  text: string;
  kind?: DeepDiveAnnotationKind;
  anchor?: [number, number] | null;
  rect?: [number, number, number, number] | null;
  x?: number;
  y?: number;
  x2?: number;
  y2?: number;
  w?: number;
  h?: number;
  color?: string;
  physical?: boolean;
  region?: DeepDiveAnnotationRegion | string;
  turn_id?: string;
  click_at_ms?: number;
  action_seq?: number;
}

export interface DeepDiveOverlayPayload {
  id?: string | null;
  text?: string;
  heard_text?: string;
  xy?: [number, number];
  x?: number;
  y?: number;
  orb?: boolean;
  orb_state?: DeepDiveOrbState;
  status_label?: string | null;
  follow?: boolean;
  pulse?: boolean;
  click_at_ms?: number | null;
  action_seq?: number | null;
  region?: DeepDiveAnnotationRegion | string | null;
  monitor?: {
    x: number;
    y: number;
    width: number;
    height: number;
    scaleFactor?: number;
  };
  annotation?: DeepDiveAnnotation | null;
  annotations?: DeepDiveAnnotation[];
}

export type DiveState = {
  id: string;
  phase: string;
  orb_state?: DeepDiveOrbState;
  status_label?: string | null;
  ai_cursor?: [number, number] | null;
  cursor_px?: [number, number] | null;
  suppress_overlay_pointer?: boolean;
  fg_hwnd?: number;
  fg_title?: string;
  answer?: string;
  ink?: [number, number];
  click_at_ms?: number;
  action_seq?: number;
  annotation?: DeepDiveAnnotation | null;
  annotations?: DeepDiveAnnotation[];
  memory_count?: number;
  proposal?: { action: string; target: string; text?: string; expected: string; recipient?: string };
  subject?: string;
  reason?: string;
  retry_after_ms?: number | null;
  cooldown_until_ms?: number | null;
  error_code?: string | null;
  cloud_trace_id?: string | null;
  failing_provider?: string | null;
  failing_model?: string | null;
  retryable?: boolean | null;
  attempt_count?: number | null;
  requests?: number;
  audio?: number;
  stt_ms?: number;
  vad_ms?: number; gate_ms?: number; encode_ms?: number; prepare_ms?: number; upload_bytes?: number;
  stt_provider?: string; stt_model?: string; capture_ms?: number; uia_ms?: number;
  llm_ttft_ms?: number; llm_total_ms?: number; llm_provider?: string; llm_model?: string;
  first_answer_ms?: number; total_ms?: number;
  first_ms?: number;
  tool_ms?: number;
  windows?: { hwnd: number; title: string }[];
  profiles?: { id: string; name: string }[];
  profile?: string;
  text?: string;
  heard_text?: string;
  has_voice_profile?: boolean;
  system_audio_peak?: number;
  window_max_peak?: number;
  window_p85_peak?: number;
  comm_peak?: number;
  comm_active?: boolean;
  active_sessions?: number;
  loopback_active?: boolean;
  loopback_window_rms?: number;
  echo_corr?: number;
  best_lag_ms?: number;
  echo_detected?: boolean;
  speaker_active?: boolean;
  visible?: boolean;
};

const TERMINAL_ORB_PHASES = new Set([
  'idle',
  'ready',
  'done',
  'stopped',
  'verified',
  'check',
  'error',
  'connecting',
]);

export function resolveOrbStatusLabel(
  orbState: DeepDiveOrbState,
  phase = '',
  voice = '',
  explicit?: string | null,
): string {
  if (phase === 'approval') return 'Approval';
  if (phase === 'waiting') {
    const cleanWait = typeof explicit === 'string' ? explicit.trim() : '';
    return cleanWait && !TERMINAL_ORB_PHASES.has(cleanWait.toLowerCase()) ? cleanWait : 'Waiting';
  }
  if (voice === 'listening' || orbState === 'listening' || phase === 'listening') return 'Listening';
  if (voice === 'audio' || orbState === 'model' || phase === 'thinking') return 'Thinking';
  if (orbState === 'action' || phase === 'executing') return 'Working';
  if (TERMINAL_ORB_PHASES.has(phase)) return '';
  const clean = typeof explicit === 'string' ? explicit.trim() : '';
  if (clean && !TERMINAL_ORB_PHASES.has(clean.toLowerCase())) return clean;
  return '';
}

export function formatRetryCountdownSec(
  cooldownUntilMs?: number | null,
  retryAfterMs?: number | null,
  nowMs = Date.now(),
): number {
  if (typeof cooldownUntilMs === 'number' && Number.isFinite(cooldownUntilMs) && cooldownUntilMs > 0) {
    return Math.max(0, Math.ceil((cooldownUntilMs - nowMs) / 1000));
  }
  if (typeof retryAfterMs === 'number' && Number.isFinite(retryAfterMs) && retryAfterMs > 0) {
    return Math.max(0, Math.ceil(retryAfterMs / 1000));
  }
  return 0;
}

export function computeComposerRows(text: string, charsPerLine = 46, maxRows = 4): number {
  if (!text) return 1;
  const lines = text.split('\n');
  let total = 0;
  for (const line of lines) {
    const len = Array.from(line).length;
    total += Math.max(1, Math.ceil(len / Math.max(12, charsPerLine)));
    if (total >= maxRows) return maxRows;
  }
  return Math.max(1, Math.min(maxRows, total));
}

const NOISE_TAG_RE = /\[(?:noise|music|inaudible|silence|blank_audio|crosstalk|overlap)\]/giu;
const STRAY_FILLER_RE = /^(?:u+h+|u+m+|e+|er+|a+h+|h+m+|m+|э+|а+|м+|гм)$/iu;
const WHISPER_SILENCE_HALLUCINATION_RE =
  /^(?:thank(?:s|\s+you)(?:\s+(?:so|very)\s+much)?\s+for\s+watching|thanks\s+for\s+watching[\s,!.]*(?:please\s+)?subscribe|please\s+subscribe(?:\s+to\s+(?:my|our)\s+channel)?|subscribe|applause|laughter|music|you|спасибо\s+за\s+просмотр|продолжение\s+следует|подписывайтесь(?:\s+на\s+канал)?|подпишись|до\s+свидания)$/iu;
const WHISPER_SUBTITLE_ARTIFACT_RE =
  /(?:subtitles\s+by|captions\s+by|transcribed\s+by|translated\s+by|amara\.org|продолжение\s+следует|субтитры\s+(?:сделал|создавал|подготовил|добавил|от)|редактор\s+субтитров|^субтитры\b)/iu;

export function isNoiseTranscript(text: string, durationMs?: number): boolean {
  const trimmed = text.trim();
  if (!trimmed) return true;
  const withoutTags = trimmed.replace(NOISE_TAG_RE, ' ').trim();
  if (!withoutTags) return true;
  // Reject punctuation-only strings (no letters or digits in any script).
  if (!/[\p{L}\p{N}]/u.test(withoutTags)) return true;
  const normalizedWord = withoutTags.replace(/[\p{P}\p{S}\s]+/gu, '');
  if (!normalizedWord) return true;
  if (!/\s/u.test(withoutTags) && STRAY_FILLER_RE.test(normalizedWord)) return true;
  const normalizedPhrase = withoutTags
    .replace(/[\p{P}\p{S}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (WHISPER_SUBTITLE_ARTIFACT_RE.test(withoutTags) || WHISPER_SUBTITLE_ARTIFACT_RE.test(normalizedPhrase)) {
    return true;
  }
  if (WHISPER_SILENCE_HALLUCINATION_RE.test(normalizedPhrase)) {
    return true;
  }
  if (
    typeof durationMs === 'number' &&
    Number.isFinite(durationMs) &&
    durationMs > 0 &&
    durationMs < 240 &&
    /^(?:ok|okay|yeah|hi|hey)$/iu.test(normalizedPhrase)
  ) {
    return true;
  }
  if (
    typeof durationMs === 'number' &&
    Number.isFinite(durationMs) &&
    durationMs > 0 &&
    durationMs < 360 &&
    Array.from(normalizedWord).length === 1 &&
    !/^\d$/u.test(normalizedWord)
  ) {
    return true;
  }
  return false;
}

const TOOL_JSON_KEY_RE = /"(?:action|thought|reasoning|tool_call|expected|deepdive_propose)"\s*:/i;

function stripBareActionJsonObjects(input: string): string {
  let out = '';
  let i = 0;
  while (i < input.length) {
    if (input[i] !== '{') {
      out += input[i];
      i += 1;
      continue;
    }
    let depth = 0;
    let inString = false;
    let escaped = false;
    let end = -1;
    for (let j = i; j < input.length; j += 1) {
      const ch = input[j];
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (ch === '\\') {
          escaped = true;
        } else if (ch === '"') {
          inString = false;
        }
        continue;
      }
      if (ch === '"') {
        inString = true;
      } else if (ch === '{') {
        depth += 1;
      } else if (ch === '}') {
        depth -= 1;
        if (depth === 0) {
          end = j;
          break;
        }
      }
    }
    if (end === -1) {
      const tail = input.slice(i);
      if (TOOL_JSON_KEY_RE.test(tail)) {
        break;
      }
      out += input[i];
      i += 1;
      continue;
    }
    const candidate = input.slice(i, end + 1);
    if (TOOL_JSON_KEY_RE.test(candidate)) {
      i = end + 1;
    } else {
      out += candidate;
      i = end + 1;
    }
  }
  return out;
}

export function sanitizeDeepDiveDisplayText(text: string): string {
  if (!text) return '';
  let cleaned = text
    .replace(/<think\b[^>]*>[\s\S]*?<\/think>/gi, '')
    .replace(/<think\b[^>]*>[\s\S]*$/gi, '')
    .replace(/<tool_call\b[^>]*>[\s\S]*?<\/tool_call>/gi, '')
    .replace(/<tool_call\b[^>]*>[\s\S]*$/gi, '');

  // Strip fenced blocks containing model action/thought JSON payloads.
  cleaned = cleaned.replace(/```(?:json)?\s*([\s\S]*?)```/gi, (full, body: string) =>
    TOOL_JSON_KEY_RE.test(body) ? '' : full,
  );
  // Strip unclosed trailing fenced JSON block with action/thought keys.
  cleaned = cleaned.replace(/```(?:json)?\s*([\s\S]*)$/gi, (full, body: string) =>
    TOOL_JSON_KEY_RE.test(body) ? '' : full,
  );

  cleaned = stripBareActionJsonObjects(cleaned);

  return cleaned
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function resolveOrbState(
  phase: string,
  voice = '',
  sending = false,
  explicit?: DeepDiveOrbState,
): DeepDiveOrbState {
  if (voice === 'listening') return 'listening';
  if (voice === 'audio' || sending) return 'model';
  if (phase === 'listening') return 'listening';
  if (phase === 'thinking' || phase === 'waiting') return 'model';
  if (phase === 'executing' || phase === 'approval') return 'action';
  if (explicit === 'listening' || explicit === 'model' || explicit === 'action' || explicit === 'idle') {
    return explicit;
  }
  return 'idle';
}

export function isFreshClickPulse(
  clickAtMs?: number | null,
  nowMs = Date.now(),
  windowMs = 650,
): boolean {
  return (
    typeof clickAtMs === 'number' &&
    Number.isFinite(clickAtMs) &&
    clickAtMs > 0 &&
    nowMs >= clickAtMs - 50 &&
    nowMs - clickAtMs < windowMs
  );
}

// Balanced turn boundary (650-850 ms) so short pauses never clip sentences mid-word.
export function acousticEnd(speechMs: number, weakTail: boolean, pauses: number) {
  if (speechMs < 550 || weakTail || pauses > 0) return 850;
  return 650;
}

export function reviewSpeech(text: string, uncertain = false): 'repeat' | 'continue' | 'review' {
  const t = text.trim();
  if (
    !t ||
    uncertain ||
    /\[(?:overlap|inaudible|music|noise|crosstalk)\]|(?:^|\n)(?:speaker|spiker|говорящий)\s*\d+:/iu.test(t)
  ) {
    return 'repeat';
  }
  if (
    t.split(/\s+/u).length < 2 ||
    /(?:[,—…-]|\.\.\.|(?:^|\s)(?:e+|uh+|um+|va|yoki|lekin|and|or|but|и|но|или|э+))\s*[.?!]?$/iu.test(t)
  ) {
    return 'continue';
  }
  return 'review';
}

export function canSubmit(text: string, review: string, recording: boolean) {
  return !!text.trim() && !recording && review !== 'repeat' && review !== 'continue';
}

export const activePhase = (p: string) => ['thinking', 'executing', 'approval', 'waiting'].includes(p);
