import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  BOT_FINISHES,
  BOT_MOODS,
  BOT_SHAPES,
  GeminiBot3D,
  SPARK_DEFAULT_AVATAR,
  eyeGeometry, getBotFaceMetrics,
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

  it('keeps eye metrics bounded, clips face inside every body silhouette, and removes detached dark sockets across all 41 shapes', () => {
    const narrowShapes = new Set([
      'spark',
      'star',
      'mini_star',
      'mini_heart',
      'mini_totem',
      'teardrop',
      'mini_clover',
      'crystal',
      'aurora_kite',
      'valkyrie_wing',
      'crown',
      'capsule',
    ]);

    for (const shapeEntry of BOT_SHAPES) {
      const m = getBotFaceMetrics(shapeEntry.id);
      const leftEyeX = 60 - m.eyeSpacingHalf;
      const rightEyeX = 60 + m.eyeSpacingHalf;
      const maxEyeRadiusX = eyeGeometry(m, 26).width / 2;
      for (const size of [26, 40, 44, 64, 104, 136]) {
        const {width, height} = eyeGeometry(m, size);
        expect(width * size / 120).toBeGreaterThan(1.65);
        expect(height / 2 + 1.5).toBeLessThan(m.mouthOffsetY);
        expect(width / 2 + 2).toBeLessThanOrEqual(m.eyeSpacingHalf);
      }
      expect(m.maxGazeX).toBeLessThanOrEqual(2.6);
      expect(m.maxGazeY).toBeLessThanOrEqual(1.8);

      if (narrowShapes.has(shapeEntry.id)) {

        expect(m.maxGazeX).toBeLessThanOrEqual(2.4);
        expect(m.maxGazeY).toBeLessThanOrEqual(1.6);
      }

      // Pupil motion is clipped inside each anchored outer eye.
      expect(leftEyeX - maxEyeRadiusX).toBeGreaterThanOrEqual(42);
      expect(rightEyeX + maxEyeRadiusX).toBeLessThanOrEqual(78);

      for (const size of [26, 44, 64, 104, 136]) {
        const html = renderToStaticMarkup(
          React.createElement(GeminiBot3D, {
            shape: shapeEntry.id,
            finish: 'cobalt_glass',
            mood: 'listening',
            size,
          }),
        );
        const clipMatch = html.match(/<clipPath id="(botClip_[^"]+)"/);
        expect(clipMatch).toBeTruthy();
        const bodyClipId = clipMatch![1];

        // No static detached oversized dark sockets anywhere
        expect(html).not.toMatch(/rx="6\.2"\s+ry="7\.4"/);
        expect(html).not.toMatch(/ry="7\.4"\s+rx="6\.2"/);

        // Eyes must sit inside a <g clip-path="url(#botClip_...)"> wrapper matching the body clipPath
        const faceGroupRegex = new RegExp(
          `<g clip-path="url\\(#${bodyClipId}\\)">(?:(?!<\\/g><g clip-path).)*translate\\(${leftEyeX}, ${m.eyeBaseY}\\)`,
        );
        expect(html).toMatch(faceGroupRegex);
      }
    }

    // Verify all 8 moods render without detached sockets on spark and orb
    for (const shape of ['spark', 'orb', 'crown', 'mini_totem'] as const) {
      for (const mood of BOT_MOODS) {
        const html = renderToStaticMarkup(
          React.createElement(GeminiBot3D, {
            shape,
            finish: shape === 'spark' ? 'gemini_spark' : 'obsidian_prism',
            mood,
            size: 104,
          }),
        );
        expect(html).not.toMatch(/rx="6\.2"\s+ry="7\.4"/);
        const clipMatch = html.match(/<clipPath id="(botClip_[^"]+)"/);
        expect(clipMatch).toBeTruthy();
        const bodyClipId = clipMatch![1];
        const m = getBotFaceMetrics(shape);
        expect(html).toContain(`<g clip-path="url(#${bodyClipId})">`);
        expect(html).toContain(`translate(${60 - m.eyeSpacingHalf}, ${m.eyeBaseY})`);
      }
    }
  });
});
