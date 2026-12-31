import { describe, expect, it, vi } from 'vitest';
import { readComposerSnowBounds } from '../src/components/SnowfallOverlay';

function bounds(top: number, left = 120, width = 700, height = 130): DOMRect {
  return { top, left, width, height, right: left + width, bottom: top + height } as DOMRect;
}

describe('composer snow placement', () => {
  it('reads the current viewport position when the composer moves without resizing', () => {
    let current = bounds(480);
    const getBoundingClientRect = vi.fn(() => current);
    const element = { isConnected: true, getBoundingClientRect } as unknown as Element;
    expect(readComposerSnowBounds(element, 900)?.top).toBe(480);
    current = bounds(710, 330, 700);
    expect(readComposerSnowBounds(element, 900)).toEqual(current);
    expect(getBoundingClientRect).toHaveBeenCalledTimes(2);
  });

  it('suppresses the snowbank for missing, detached, hidden or off-screen composers', () => {
    const getBoundingClientRect = vi.fn(() => bounds(450));
    expect(readComposerSnowBounds(null, 900)).toBeNull();
    expect(readComposerSnowBounds({ isConnected: false, getBoundingClientRect } as unknown as Element, 900)).toBeNull();
    expect(getBoundingClientRect).not.toHaveBeenCalled();
    for (const rect of [bounds(0, 0, 0, 0), bounds(901), bounds(-140)]) {
      const element = { isConnected: true, getBoundingClientRect: () => rect } as unknown as Element;
      expect(readComposerSnowBounds(element, 900)).toBeNull();
    }
  });
});
