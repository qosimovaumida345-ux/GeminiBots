export type DeepDiveOrbState = 'idle' | 'listening' | 'model' | 'action';
export type DeepDiveAnnotationKind = 'answer' | 'label' | 'box' | 'line';
export type DeepDiveAnnotationRegion = 'top' | 'middle' | 'bottom' | 'left' | 'right';

export interface DeepDiveAnnotation {
  text: string;
  kind?: DeepDiveAnnotationKind;
  anchor?: [number, number] | null;
  rect?: [number, number, number, number] | null;
  x?: number;
  y?: number;
  w?: number;
  h?: number;
  physical?: boolean;
  region?: DeepDiveAnnotationRegion | string;
  turn_id?: string;
  click_at_ms?: number;
  action_seq?: number;
}

export interface DeepDiveOverlayPayload {
  id?: string | null;
  text?: string;
  xy?: [number, number];
  x?: number;
  y?: number;
  orb?: boolean;
  orb_state?: DeepDiveOrbState;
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
}

export type DiveState = {
  id: string;
  phase: string;
  orb_state?: DeepDiveOrbState;
  answer?: string;
  ink?: [number, number];
  click_at_ms?: number;
  action_seq?: number;
  annotation?: DeepDiveAnnotation | null;
  proposal?: { action: string; target: string; text?: string; expected: string; recipient?: string };
  subject?: string;
  reason?: string;
  requests?: number;
  audio?: number;
  stt_ms?: number;
  first_ms?: number;
  tool_ms?: number;
  windows?: { hwnd: number; title: string }[];
  profiles?: { id: string; name: string }[];
  profile?: string;
  text?: string;
};

export function resolveOrbState(
  phase: string,
  voice = '',
  sending = false,
  explicit?: DeepDiveOrbState,
): DeepDiveOrbState {
  if (voice === 'listening') return 'listening';
  if (voice === 'audio' || sending) return 'model';
  if (phase === 'listening') return 'listening';
  if (phase === 'thinking') return 'model';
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

// A pause ends a recording candidate, never an action. Review is mandatory even
// when the microphone hears a grammatical command from another speaker.
export function acousticEnd(speechMs: number, weakTail: boolean, pauses: number) {
  if (speechMs < 650 || weakTail || pauses > 0) return 1550;
  return 1200;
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

export const activePhase = (p: string) => ['thinking', 'executing', 'approval'].includes(p);
