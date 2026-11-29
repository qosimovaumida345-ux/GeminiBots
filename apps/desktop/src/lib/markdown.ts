import MarkdownIt from 'markdown-it';
import DOMPurify from 'dompurify';
import hljs from 'highlight.js';

const MENTION_PATTERN_BASE = '[A-Za-z][A-Za-z0-9_-]{0,48}';

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function buildMentionRegex(knownBotNames: string[] = []): RegExp {
  const cleanedNames = Array.from(
    new Set(
      knownBotNames
        .map((n) => n.trim())
        .filter((n) => n.length > 0 && !/[<>]/.test(n)),
    ),
  ).sort((a, b) => b.length - a.length);

  const nameBranch = cleanedNames.length > 0 ? `${cleanedNames.map(escapeRegex).join('|')}|` : '';
  return new RegExp(
    `(^|[\\s(\\[\\"'“‘])(@(?:${nameBranch}${MENTION_PATTERN_BASE}))(?=$|[\\s,:;!?\\)\\]\\"'”’]|\\.(?=\\s|$))`,
    'g',
  );
}

export interface MentionSegment {
  text: string;
  isMention: boolean;
}

/**
 * Splits plain text into literal segments and highlighted @BotName mention tokens
 * without matching email addresses or partial word suffixes.
 */
export function splitBotMentions(text: string, knownBotNames: string[] = []): MentionSegment[] {
  if (!text) return [];
  const regex = buildMentionRegex(knownBotNames);

  const segments: MentionSegment[] = [];
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(text)) !== null) {
    const prefix = match[1] || '';
    const mention = match[2];
    const matchStart = match.index;
    const mentionStart = matchStart + prefix.length;
    if (mentionStart > lastIndex) {
      segments.push({ text: text.slice(lastIndex, mentionStart), isMention: false });
    }
    segments.push({ text: mention, isMention: true });
    lastIndex = mentionStart + mention.length;
  }
  if (lastIndex < text.length) {
    segments.push({ text: text.slice(lastIndex), isMention: false });
  }
  return segments;
}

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

md.core.ruler.after('linkify', 'bot_mentions', (state) => {
  const TokenCtor = state.Token;
  const knownBotNames: string[] = Array.isArray(state.env?.knownBotNames)
    ? state.env.knownBotNames
    : [];
  const mentionRegex = buildMentionRegex(knownBotNames);

  for (const blockToken of state.tokens) {
    if (blockToken.type !== 'inline' || !blockToken.children) continue;
    const nextChildren: any[] = [];
    let linkDepth = 0;

    for (const child of blockToken.children) {
      if (child.type === 'link_open') {
        linkDepth += 1;
        nextChildren.push(child);
        continue;
      }
      if (child.type === 'link_close') {
        linkDepth = Math.max(0, linkDepth - 1);
        nextChildren.push(child);
        continue;
      }
      if (child.type !== 'text' || linkDepth > 0 || !child.content.includes('@')) {
        nextChildren.push(child);
        continue;
      }

      const content = child.content;
      mentionRegex.lastIndex = 0;
      let cursor = 0;
      let m: RegExpExecArray | null;
      let matchedAny = false;

      while ((m = mentionRegex.exec(content)) !== null) {
        matchedAny = true;
        const prefix = m[1] || '';
        const mention = m[2];
        const mentionStart = m.index + prefix.length;
        if (mentionStart > cursor) {
          const t = new TokenCtor('text', '', 0);
          t.content = content.slice(cursor, mentionStart);
          nextChildren.push(t);
        }
        const span = new TokenCtor('html_inline', '', 0);
        span.content = `<span class="mention-bot-blue">${md.utils.escapeHtml(mention)}</span>`;
        nextChildren.push(span);
        cursor = mentionStart + mention.length;
      }

      if (!matchedAny) {
        nextChildren.push(child);
      } else if (cursor < content.length) {
        const tail = new TokenCtor('text', '', 0);
        tail.content = content.slice(cursor);
        nextChildren.push(tail);
      }
    }

    blockToken.children = nextChildren;
  }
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
export function renderSafeMarkdown(
  raw: string,
  isStreaming = false,
  knownBotNames: string[] = [],
): string {
  const stabilized = stabilizeStreamingMarkdown(raw, isStreaming);
  const rendered = md.render(stabilized, { knownBotNames });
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
