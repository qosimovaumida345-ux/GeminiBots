import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  BOT_FINISHES,
  BOT_SHAPES,
  GeminiBot3D,
  SPARK_DEFAULT_AVATAR,
  getDefaultAvatarForBot,
  normalizeBotFinish,
} from '../src/components/GeminiBot3D';

describe('GeminiBot3D catalog and finishes', () => {
  it('provides 41+ crisp vector shapes, 30+ glossy/animated finishes, and visor-free Spark default', () => {
    expect(BOT_SHAPES.length).toBeGreaterThanOrEqual(41);
    expect(BOT_FINISHES.length).toBeGreaterThanOrEqual(30);
    expect(getDefaultAvatarForBot('direct_model')).toEqual(SPARK_DEFAULT_AVATAR);
    expect(SPARK_DEFAULT_AVATAR).toEqual({ shape: 'spark', finish: 'gemini_spark' });

    const sparkHtml = renderToStaticMarkup(
      React.createElement(GeminiBot3D, {
        shape: 'spark',
        finish: 'gemini_spark',
        mood: 'idle',
        size: 104,
      }),
    );
    expect(sparkHtml).not.toContain('bot-visor-plate');
    expect(sparkHtml).toContain('gemini_spark');

    expect(normalizeBotFinish('gemini_spark')).toBe('gemini_spark');
    expect(normalizeBotFinish('mini_lavender')).toBe('mini_lavender');
    expect(normalizeBotFinish('gemini_rainbow')).toBe('gemini_rainbow');
    expect(normalizeBotFinish('glacier_frost')).toBe('glacier_frost');
    expect(normalizeBotFinish('aurora_crystal')).toBe('aurora_crystal');
    expect(normalizeBotFinish('aurora_borealis')).toBe('aurora_borealis');
    expect(normalizeBotFinish('cyber_neon')).toBe('cyber_neon');
    expect(normalizeBotFinish('obsidian_prism')).toBe('obsidian_prism');
  });
});
