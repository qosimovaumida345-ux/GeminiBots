import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import App from '../src/App';
import { StudioInteractiveShowcase } from '../src/components/StudioInteractiveShowcase';
import {
  BOT_SPECIMENS,
  CLOUD_TIERS,
  GEMINI_MODELS,
  SLASH_MODES,
} from '../src/data/studioCatalog';

describe('Gemini Bots Web Catalog & SSR Render', () => {
  it('exposes all flagship slash modes, Gemini 4 models, and UZS cloud tiers', () => {
    const commands = SLASH_MODES.map((m) => m.command);
    expect(commands).toEqual(
      expect.arrayContaining([
        '/image',
        '/plan',
        '/goal',
        '/boost',
        '/teamwork',
        '/swarm',
        '/browser',
        '/computer',
        '/council',
      ]),
    );

    expect(GEMINI_MODELS.map((m) => m.id)).toEqual([
      'gemini-4-kripton',
      'gemini-4-carbon',
      'gemini-4-neon',
      'gemini-4-argon',
      'gemini-4-hydrogen',
      'claude-opus-5-5',
      'claude-fable-5-2',
    ]);

    expect(CLOUD_TIERS.map((t) => t.code)).toEqual(['basic', 'pro', 'max', 'ultra']);
    expect(BOT_SPECIMENS.length).toBeGreaterThanOrEqual(6);
    expect(BOT_SPECIMENS[0].id).toBe('spark');
  });

  it('renders App cleanly without errors and without any rainbow computer-use references', () => {
    const html = renderToStaticMarkup(<App />);

    expect(html).toContain('Gemini Minis');
    expect(html).toContain('Download for Windows (.exe)');
    expect(html).toContain('logo.png');
    expect(html).toContain('gemini_bots_intro.mp4');
    expect(html).toContain('https://github.com/qosimovaumida345-ux/GeminiBots/releases/latest');
    expect(html).toContain('Blue Computer Use');
    expect(html).toContain('20k UZS / mo');
    expect(html).toContain('SHA256');
    expect(html.toLowerCase()).not.toContain('rainbow');

    const showcaseHtml = renderToStaticMarkup(<StudioInteractiveShowcase />);
    expect(showcaseHtml).toContain('Blue Aura Only');
    expect(showcaseHtml).toContain('Standalone Desktop Cursor');
    expect(showcaseHtml.toLowerCase()).not.toContain('rainbow');
  });

  it('ships required static brand logo and intro video assets in public/', () => {
    const publicDir = path.resolve(process.cwd(), 'public');
    const logoStat = fs.statSync(path.join(publicDir, 'logo.png'));
    const videoStat = fs.statSync(path.join(publicDir, 'gemini_bots_intro.mp4'));

    expect(logoStat.isFile()).toBe(true);
    expect(logoStat.size).toBeGreaterThan(50_000);
    expect(logoStat.size).toBeLessThan(600_000);

    expect(videoStat.isFile()).toBe(true);
    expect(videoStat.size).toBeGreaterThan(5_000_000);

    // Ensure inline showcase video classes actually exist in web.css and fit cleanly at 100% 16:9
    const css = fs.readFileSync(path.resolve(process.cwd(), 'src/styles/web.css'), 'utf8');
    expect(css).toContain('.video-viewport');
    expect(css).toContain('.showcase-video-el');
    expect(css).toMatch(/\.showcase-video-el[\s\S]*width:\s*100%/);
    expect(css).toMatch(/\.showcase-video-el[\s\S]*object-fit:\s*contain/);
  });
});
