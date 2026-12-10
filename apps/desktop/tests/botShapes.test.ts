import { describe, expect, it } from 'vitest';
import {
  BOT_FINISHES,
  BOT_SHAPES,
  normalizeBotFinish,
} from '../src/components/GeminiBot3D';

describe('GeminiBot3D catalog and finishes', () => {
  it('provides 32+ crisp vector shapes and 22+ rich finishes including animated ones', () => {
    expect(BOT_SHAPES.length).toBeGreaterThanOrEqual(32);
    expect(BOT_FINISHES.length).toBeGreaterThanOrEqual(22);
    expect(normalizeBotFinish('gemini_rainbow')).toBe('gemini_rainbow');
    expect(normalizeBotFinish('glacier_frost')).toBe('glacier_frost');
    expect(normalizeBotFinish('aurora_crystal')).toBe('aurora_crystal');
    expect(normalizeBotFinish('aurora_borealis')).toBe('aurora_borealis');
    expect(normalizeBotFinish('cyber_neon')).toBe('cyber_neon');
    expect(normalizeBotFinish('obsidian_prism')).toBe('obsidian_prism');
  });
});
