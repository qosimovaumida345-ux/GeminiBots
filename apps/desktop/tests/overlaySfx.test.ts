import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  isOverlaySfxEnabled,
  playAgentClickSfx,
  resetOverlaySfxForTests,
} from '../src/lib/overlaySfx';

describe('overlaySfx tactile click synthesizer', () => {
  const originalAudioCtx = (globalThis as Record<string, unknown>).AudioContext;
  const originalMatchMedia = typeof window !== 'undefined' ? window.matchMedia : undefined;

  afterEach(() => {
    resetOverlaySfxForTests();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    if (typeof window !== 'undefined') {
      window.localStorage?.removeItem('gm_overlay_sfx');
      delete document.documentElement.dataset.reducedMotion;
      if (originalMatchMedia) {
        window.matchMedia = originalMatchMedia;
      }
    }
    if (originalAudioCtx === undefined) {
      delete (globalThis as Record<string, unknown>).AudioContext;
    } else {
      (globalThis as Record<string, unknown>).AudioContext = originalAudioCtx;
    }
  });

  function installMockBrowserEnv() {
    const store = new Map<string, string>();
    const starts: number[] = [];
    const freqs: number[] = [];
    class MockAudioContext {
      currentTime = 1.0;
      state = 'running';
      destination = {};
      resume = vi.fn().mockResolvedValue(undefined);
      createOscillator() {
        return {
          type: 'sine',
          frequency: {
            setValueAtTime: vi.fn((hz: number) => freqs.push(hz)),
            exponentialRampToValueAtTime: vi.fn(),
          },
          connect: vi.fn(),
          start: vi.fn((t: number) => starts.push(t)),
          stop: vi.fn(),
        };
      }
      createGain() {
        return {
          gain: {
            setValueAtTime: vi.fn(),
            linearRampToValueAtTime: vi.fn(),
            exponentialRampToValueAtTime: vi.fn(),
          },
          connect: vi.fn(),
        };
      }
    }
    const mockWin = {
      AudioContext: MockAudioContext,
      localStorage: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => { store.set(k, v); },
        removeItem: (k: string) => { store.delete(k); },
      },
      matchMedia: () => ({ matches: false }),
    };
    const mockDoc = {
      documentElement: { dataset: {} as Record<string, string> },
    };
    vi.stubGlobal('window', mockWin);
    vi.stubGlobal('document', mockDoc);
    vi.stubGlobal('AudioContext', MockAudioContext);
    return { starts, freqs, mockWin, mockDoc };
  }

  it('safely no-ops when AudioContext is absent', () => {
    delete (globalThis as Record<string, unknown>).AudioContext;
    expect(playAgentClickSfx('click')).toBe(false);
  });

  it('respects gm_overlay_sfx=off mute flag and reduced-motion preference', () => {
    const { mockWin, mockDoc } = installMockBrowserEnv();
    mockWin.localStorage.setItem('gm_overlay_sfx', 'off');
    expect(isOverlaySfxEnabled()).toBe(false);
    expect(playAgentClickSfx('click')).toBe(false);

    mockWin.localStorage.removeItem('gm_overlay_sfx');
    mockDoc.documentElement.dataset.reducedMotion = 'true';
    expect(isOverlaySfxEnabled()).toBe(false);
    expect(playAgentClickSfx('click')).toBe(false);
  });

  it('debounces rapid clicks within 65ms and synthesizes dual pulses for double_click', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-30T04:00:00Z'));
    const { starts, freqs } = installMockBrowserEnv();

    expect(playAgentClickSfx('click')).toBe(true);
    expect(starts.length).toBe(1);
    expect(freqs[0]).toBe(1350);

    // Within 65ms debounce window -> suppressed.
    vi.advanceTimersByTime(30);
    expect(playAgentClickSfx('click')).toBe(false);
    expect(starts.length).toBe(1);

    // Past 65ms -> double_click produces 2 spaced taps.
    vi.advanceTimersByTime(50);
    expect(playAgentClickSfx('double_click')).toBe(true);
    expect(starts.length).toBe(3);
    expect(starts[2] - starts[1]).toBeCloseTo(0.072, 3);
  });
});
