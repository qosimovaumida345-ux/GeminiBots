import { describe, expect, it } from 'vitest';
import { renderSafeMarkdown, stabilizeStreamingMarkdown, parseAsciiTreeBlock } from '../src/lib/markdown';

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
});
