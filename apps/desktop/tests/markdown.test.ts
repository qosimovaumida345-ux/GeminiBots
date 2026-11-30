import { describe, expect, it } from 'vitest';
import {
  extractPromptContextTags,
  parseAsciiTreeBlock,
  renderSafeMarkdown,
  splitBotMentions,
  splitContextAndBotMentions,
  stabilizeStreamingMarkdown,
} from '../src/lib/markdown';

describe('Streaming-safe Markdown, Sanitizer & Tree Parser', () => {
  it('produces identical final render after split bold and fenced code chunks', () => {
    const full = '# Sarlavha\n\nBu **muhim matn** va `inline_code`.\n\n```ts\nconst x = 1;\n```\n\n| Ustun | Qiymat |\n|---|---|\n| A | 1 |';
    const partial = stabilizeStreamingMarkdown('# Sarlavha\n\nBu **muhim', true);
    expect(partial).toContain('**muhim**');
    const htmlFinalFromStream = renderSafeMarkdown(full, false);
    const htmlSinglePass = renderSafeMarkdown(full, false);
    expect(htmlFinalFromStream).toBe(htmlSinglePass);
    expect(htmlSinglePass).toContain('<table>');
  });

  it('strips dangerous links, raw HTML scripts, and fake approval buttons', () => {
    const malicious =
      '[Click](javascript:alert(1)) [Safe](https://example.com) <script>alert(2)</script> <button onclick="approve()">Approve</button>';
    const safe = renderSafeMarkdown(malicious, false);
    expect(safe).not.toContain('href="javascript:');
    expect(safe).toContain('href="https://example.com"');
    expect(safe).not.toContain('<script');
    expect(safe).not.toContain('<button');
  });

  it('parses ASCII tree blocks cleanly without crashing on malformed text', () => {
    const ok = parseAsciiTreeBlock('src/\n  ├── app.ts\n  └── test.ts');
    expect(ok.valid).toBe(true);
    expect(ok.lines.length).toBe(3);
    const bad = parseAsciiTreeBlock('\0bad');
    expect(bad.valid).toBe(false);
  });

  it('highlights @file/@errors/@git/@port context chips & @Bot mentions while ignoring emails, inline code, and URLs', () => {
    const md = renderSafeMarkdown(
      'Check @errors and @git and @port and @file src/App.tsx with **@Planner**, not dev@errors.com or `@git` or https://x.com/@Handle.',
      false,
      ['Planner'],
    );
    expect(md).toContain('<span class="mention-bot-blue mention-context-chip">@errors</span>');
    expect(md).toContain('<span class="mention-bot-blue mention-context-chip">@git</span>');
    expect(md).toContain('<span class="mention-bot-blue mention-context-chip">@port</span>');
    expect(md).toContain('<span class="mention-bot-blue mention-context-chip">@file src/App.tsx</span>');
    expect(md).toContain('<span class="mention-bot-blue">@Planner</span>');
    expect(md).not.toContain('mention-context-chip">@git</span></code>');
    expect(md).not.toContain('@Handle</span>');
    expect(md).not.toContain('@errors.com</span>');

    const extracted = extractPromptContextTags(
      'Fix @errors in @file src/App.tsx. Also inspect @src/lib/runtime.ts, @vite.config.ts, @e2e.test.ts, @git, @port, `@errors`, dev@example.com, https://x.com/@Handle and @Planner',
      ['Planner'],
    );
    expect(extracted.hasErrors).toBe(true);
    expect(extracted.hasGit).toBe(true);
    expect(extracted.hasPort).toBe(true);
    expect(extracted.filePaths).toEqual([
      'src/App.tsx',
      'src/lib/runtime.ts',
      'vite.config.ts',
      'e2e.test.ts',
    ]);

    const guardedFile = extractPromptContextTags('Use @file @errors cleanly', ['Planner']);
    expect(guardedFile.filePaths).toEqual([]);
    expect(guardedFile.hasErrors).toBe(true);

    const botOnly = splitBotMentions('Ping @Planner not user@example.com or https://x.com/@Handle', ['Planner']);
    expect(botOnly.filter((s) => s.isMention).map((s) => s.text)).toEqual(['@Planner']);

    const mixed = splitContextAndBotMentions('Run `@port` vs @port and @Planner', ['Planner']);
    expect(mixed.filter((s) => s.kind === 'context_tag').map((s) => s.text)).toEqual(['@port']);
    expect(mixed.filter((s) => s.kind === 'bot_mention').map((s) => s.text)).toEqual(['@Planner']);
  });
});
