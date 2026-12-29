// Subtle zero-dependency studio click synthesizer for verified DeepDive and multi-agent clicks.
// Respects explicit mute (`localStorage.gm_overlay_sfx = 'off'`) and reduced-motion preferences.

export type OverlayClickSfxKind = 'click' | 'double_click' | 'right_click';

let sharedAudioCtx: AudioContext | null = null;
let lastSfxMs = 0;

const DEBOUNCE_MS = 65;

export function isOverlaySfxEnabled(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    if (window.localStorage?.getItem('gm_overlay_sfx') === 'off') {
      return false;
    }
  } catch {
    // Ignore storage access errors in restricted webviews.
  }
  if (typeof document !== 'undefined' && document.documentElement?.dataset?.reducedMotion === 'true') {
    return false;
  }
  if (typeof window.matchMedia === 'function') {
    try {
      if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
        return false;
      }
    } catch {
      // Ignore matchMedia errors.
    }
  }
  return true;
}

function getAudioContext(): AudioContext | null {
  if (typeof window === 'undefined') return null;
  const Ctor =
    (window as unknown as { AudioContext?: typeof AudioContext; webkitAudioContext?: typeof AudioContext })
      .AudioContext ??
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (typeof Ctor !== 'function') return null;
  if (!sharedAudioCtx) {
    try {
      sharedAudioCtx = new Ctor();
    } catch {
      return null;
    }
  }
  if (sharedAudioCtx.state === 'suspended' && typeof sharedAudioCtx.resume === 'function') {
    sharedAudioCtx.resume().catch(() => {
      // Autoplay policies may keep context suspended until user interaction.
    });
  }
  return sharedAudioCtx;
}

function scheduleTapPulse(
  ctx: AudioContext,
  startOffsetSec: number,
  startFreqHz: number,
  endFreqHz: number,
  peakGain: number,
): void {
  const t0 = ctx.currentTime + startOffsetSec;
  const osc = ctx.createOscillator();
  const gain = ctx.createGain();
  osc.type = 'sine';
  osc.frequency.setValueAtTime(startFreqHz, t0);
  osc.frequency.exponentialRampToValueAtTime(endFreqHz, t0 + 0.036);

  gain.gain.setValueAtTime(0.0001, t0);
  gain.gain.linearRampToValueAtTime(peakGain, t0 + 0.004);
  gain.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.042);

  osc.connect(gain);
  gain.connect(ctx.destination);
  osc.start(t0);
  osc.stop(t0 + 0.048);
}

export function playAgentClickSfx(kind: OverlayClickSfxKind = 'click'): boolean {
  if (!isOverlaySfxEnabled()) return false;
  const now = Date.now();
  if (lastSfxMs > 0 && now - lastSfxMs < DEBOUNCE_MS) return false;
  const ctx = getAudioContext();
  if (!ctx) return false;
  lastSfxMs = now;
  try {
    if (kind === 'right_click') {
      scheduleTapPulse(ctx, 0, 920, 340, 0.1);
    } else if (kind === 'double_click') {
      scheduleTapPulse(ctx, 0, 1350, 480, 0.11);
      scheduleTapPulse(ctx, 0.072, 1480, 520, 0.085);
    } else {
      scheduleTapPulse(ctx, 0, 1350, 480, 0.11);
    }
    return true;
  } catch {
    return false;
  }
}

export function resetOverlaySfxForTests(): void {
  sharedAudioCtx = null;
  lastSfxMs = 0;
}
