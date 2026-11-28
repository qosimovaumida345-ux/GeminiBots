import MarkdownIt from 'markdown-it';
import DOMPurify from 'dompurify';
import hljs from 'highlight.js';

const md: MarkdownIt = new MarkdownIt({
  html: false,
  linkify: true,
  breaks: true,
  highlight(str: string, lang: string): string {
    if (lang && hljs.getLanguage(lang)) {
      try {
        return `<pre class="hljs"><code data-lang="${lang}">${hljs.highlight(str, { language: lang }).value}</code></pre>`;
      } catch {}
    }
    return `<pre class="hljs"><code>${md.utils.escapeHtml(str)}</code></pre>`;
  },
});

const defaultLinkOpen =
  md.renderer.rules.link_open ||
  ((tokens: any, idx: any, options: any, _env: any, self: any) => self.renderToken(tokens, idx, options));

md.renderer.rules.link_open = (tokens: any, idx: any, options: any, env: any, self: any) => {
  const hrefIdx = tokens[idx].attrIndex('href');
  if (hrefIdx >= 0) {
    const href = tokens[idx].attrs?.[hrefIdx]?.[1] || '';
    const allowed = /^(https?:|mailto:|#)/i.test(href);
    if (!allowed) {
      tokens[idx].attrs![hrefIdx][1] = '#blocked-unsafe-scheme';
    } else {
      tokens[idx].attrSet('target', '_blank');
      tokens[idx].attrSet('rel', 'noopener noreferrer');
    }
  }
  return defaultLinkOpen(tokens, idx, options, env, self);
};

/**
 * Balances unclosed fenced code blocks or dangling bold markers during token streaming
 * so streaming renders smoothly and matches the final single-pass render without visual jumps.
 */
export function stabilizeStreamingMarkdown(raw: string, isStreaming: boolean): string {
  if (!isStreaming) return raw;
  let out = raw;
  const fenceMatches = out.match(/```/g);
  if (fenceMatches && fenceMatches.length % 2 === 1) {
    out += '\n```';
  }
  // Balance unclosed ** bold marker on the last line if odd
  const lastLine = out.split('\n').pop() || '';
  const boldCount = (lastLine.match(/\*\*/g) || []).length;
  if (boldCount % 2 === 1) {
    out += '**';
  }
  return out;
}

/**
 * Renders untrusted model Markdown strictly into sanitized HTML.
 * Never turns model output into native interactive buttons or approval cards.
 */
export function renderSafeMarkdown(raw: string, isStreaming = false): string {
  const stabilized = stabilizeStreamingMarkdown(raw, isStreaming);
  const rendered = md.render(stabilized);
  if (typeof window !== 'undefined' && typeof DOMPurify?.sanitize === 'function') {
    return DOMPurify.sanitize(rendered, {
      ALLOWED_TAGS: [
        'p', 'br', 'strong', 'em', 'del', 'code', 'pre', 'blockquote',
        'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
        'ul', 'ol', 'li', 'input',
        'table', 'thead', 'tbody', 'tr', 'th', 'td',
        'a', 'hr', 'span',
      ],
      ALLOWED_ATTR: ['href', 'target', 'rel', 'class', 'type', 'checked', 'disabled', 'data-lang'],
      FORBID_TAGS: ['script', 'style', 'iframe', 'object', 'embed', 'form', 'button', 'textarea', 'select'],
    });
  }
  // Safe fallback in pure Node unit-test environment (markdown-it already sets html: false, escaping raw tags)
  return rendered
    .replace(/<script[\s\S]*?>[\s\S]*?<\/script>/gi, '')
    .replace(/<\/?(button|form|iframe|object|embed|style|textarea|select)[^>]*>/gi, '');
}

export interface AsciiTreeParseResult {
  valid: boolean;
  lines: { depth: number; label: string; isDir: boolean }[];
}

export function parseAsciiTreeBlock(text: string): AsciiTreeParseResult {
  const lines = text.split(/\r?\n/).filter((l) => l.trim().length > 0);
  if (lines.length === 0) return { valid: false, lines: [] };
  const parsed: { depth: number; label: string; isDir: boolean }[] = [];
  for (const line of lines) {
    if (line.includes('\0') || line.length > 260) {
      return { valid: false, lines: [] };
    }
    const clean = line.replace(/[│├└─|`]/g, '  ');
    const leadingSpaces = clean.length - clean.trimStart().length;
    const label = clean.trim();
    if (!label) continue;
    parsed.push({
      depth: Math.floor(leadingSpaces / 2),
      label,
      isDir: label.endsWith('/') || !label.includes('.'),
    });
  }
  return { valid: parsed.length > 0, lines: parsed };
}
