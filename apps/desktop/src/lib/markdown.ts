import MarkdownIt from 'markdown-it';
import DOMPurify from 'dompurify';
import hljs from 'highlight.js/lib/core';
import javascript from 'highlight.js/lib/languages/javascript';
import typescript from 'highlight.js/lib/languages/typescript';
import python from 'highlight.js/lib/languages/python';
import rust from 'highlight.js/lib/languages/rust';
import kotlin from 'highlight.js/lib/languages/kotlin';
import java from 'highlight.js/lib/languages/java';
import json from 'highlight.js/lib/languages/json';
import bash from 'highlight.js/lib/languages/bash';
import powershell from 'highlight.js/lib/languages/powershell';
import xml from 'highlight.js/lib/languages/xml';
import css from 'highlight.js/lib/languages/css';
import sql from 'highlight.js/lib/languages/sql';
import yaml from 'highlight.js/lib/languages/yaml';
import markdownLang from 'highlight.js/lib/languages/markdown';
import cpp from 'highlight.js/lib/languages/cpp';
import csharp from 'highlight.js/lib/languages/csharp';
import go from 'highlight.js/lib/languages/go';
import diff from 'highlight.js/lib/languages/diff';

hljs.registerLanguage('javascript', javascript);
hljs.registerLanguage('typescript', typescript);
hljs.registerLanguage('python', python);
hljs.registerLanguage('rust', rust);
hljs.registerLanguage('kotlin', kotlin);
hljs.registerLanguage('java', java);
hljs.registerLanguage('json', json);
hljs.registerLanguage('bash', bash);
hljs.registerLanguage('powershell', powershell);
hljs.registerLanguage('xml', xml);
hljs.registerLanguage('css', css);
hljs.registerLanguage('sql', sql);
hljs.registerLanguage('yaml', yaml);
hljs.registerLanguage('markdown', markdownLang);
hljs.registerLanguage('cpp', cpp);
hljs.registerLanguage('csharp', csharp);
hljs.registerLanguage('go', go);
hljs.registerLanguage('diff', diff);

export { hljs };

const MAX_HIGHLIGHT_CACHE = 128;
const highlightCache = new Map<string, string>();
let streamingHighlightDisabled = false;
let lastStreamRenderAtMs = 0;
let lastStreamRenderKey = '';
let lastStreamRenderHtml = '';
const STREAM_RENDER_THROTTLE_MS = 80;

const MENTION_PATTERN_BASE = '[A-Za-z][A-Za-z0-9_-]{0,48}';

export const CONTEXT_CHIP_TAGS = ['file', 'errors', 'git', 'port'] as const;
export type ContextTagKind = (typeof CONTEXT_CHIP_TAGS)[number];

const CONTEXT_FILE_EXT_PATTERN =
  '(?:[cm]?[jt]sx?|rs|py|go|java|rb|php|css|scss|html|json|toml|ya?ml|md|txt|sql|sh|ps1|env|lock|svg|png|pdf|xlsx|docx|zip)';
const CONTEXT_PATH_PATTERN = `(?:[A-Za-z0-9_.-]+\\/[A-Za-z0-9_.\\/-]*[A-Za-z0-9_-]|(?:[A-Za-z0-9_-]+\\.)+${CONTEXT_FILE_EXT_PATTERN}|\\.env(?:\\.[A-Za-z0-9_-]+)?)`;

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

function buildCombinedTagAndMentionRegex(knownBotNames: string[] = []): RegExp {
  const cleanedNames = Array.from(
    new Set(
      knownBotNames
        .map((n) => n.trim())
        .filter((n) => n.length > 0 && !/[<>]/.test(n)),
    ),
  ).sort((a, b) => b.length - a.length);

  const nameBranch = cleanedNames.length > 0 ? `${cleanedNames.map(escapeRegex).join('|')}|` : '';
  return new RegExp(
    `(^|[\\s(\\[\\"'“‘])(@file[ \\t]+[^\\s@,;!?\\)\\]\\"'”’][^\\s,;!?\\)\\]\\"'”’]*?|@(?:errors|git|port|file)\\b|@(?:${CONTEXT_PATH_PATTERN})|@(?:${nameBranch}${MENTION_PATTERN_BASE}))(?=$|[\\s,:;!?\\)\\]\\"'”’]|\\.(?=\\s|$))`,
    'gi',
  );
}

export function classifyContextTagToken(token: string): {
  tagType: ContextTagKind;
  value?: string;
} | null {
  const trimmed = token.trim();
  if (!trimmed.startsWith('@')) return null;
  const lower = trimmed.toLowerCase();
  if (lower === '@errors') return { tagType: 'errors' };
  if (lower === '@git') return { tagType: 'git' };
  if (lower === '@port') return { tagType: 'port' };
  if (lower === '@file') return { tagType: 'file' };
  const fileCmd = /^@file\s+([^\s,;!?)\]"'”’]+)$/i.exec(trimmed);
  if (fileCmd) {
    return { tagType: 'file', value: fileCmd[1] };
  }
  const afterAt = trimmed.slice(1);
  const pathCheck = new RegExp(`^${CONTEXT_PATH_PATTERN}$`, 'i');
  if (pathCheck.test(afterAt)) {
    return { tagType: 'file', value: afterAt };
  }
  return null;
}

export interface MentionSegment {
  text: string;
  isMention: boolean;
}

export interface ContextChipSegment {
  text: string;
  kind: 'text' | 'bot_mention' | 'context_tag';
  tagType?: ContextTagKind;
  value?: string;
}

export interface ExtractedContextTags {
  hasErrors: boolean;
  hasGit: boolean;
  hasPort: boolean;
  filePaths: string[];
  segments: ContextChipSegment[];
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

/**
 * Splits plain text into literal text, @BotName mentions, and context chips
 * (@errors, @git, @port, @file <path>, @path/to/file.ext), ignoring inline code,
 * emails, and URLs such as https://x.com/@Handle.
 */
export function splitContextAndBotMentions(
  text: string,
  knownBotNames: string[] = [],
): ContextChipSegment[] {
  if (!text) return [];
  const codeOrUrlRegex = /(```[\s\S]*?```|`[^`\r\n]*`|https?:\/\/[^\s)]+)/g;
  const segments: ContextChipSegment[] = [];
  const tagRegex = buildCombinedTagAndMentionRegex(knownBotNames);
  const botNameSet = new Set(knownBotNames.map((n) => n.trim().toLowerCase()).filter(Boolean));

  const processPlainChunk = (chunk: string) => {
    if (!chunk) return;
    tagRegex.lastIndex = 0;
    let cursor = 0;
    let m: RegExpExecArray | null;
    while ((m = tagRegex.exec(chunk)) !== null) {
      const prefix = m[1] || '';
      const rawToken = m[2];
      const tokenStart = m.index + prefix.length;
      if (tokenStart > cursor) {
        segments.push({ text: chunk.slice(cursor, tokenStart), kind: 'text' });
      }
      const ctx = classifyContextTagToken(rawToken);
      if (ctx && !botNameSet.has(rawToken.slice(1).toLowerCase())) {
        segments.push({
          text: rawToken,
          kind: 'context_tag',
          tagType: ctx.tagType,
          value: ctx.value,
        });
      } else {
        segments.push({ text: rawToken, kind: 'bot_mention' });
      }
      cursor = tokenStart + rawToken.length;
    }
    if (cursor < chunk.length) {
      segments.push({ text: chunk.slice(cursor), kind: 'text' });
    }
  };

  let outerCursor = 0;
  let codeMatch: RegExpExecArray | null;
  while ((codeMatch = codeOrUrlRegex.exec(text)) !== null) {
    if (codeMatch.index > outerCursor) {
      processPlainChunk(text.slice(outerCursor, codeMatch.index));
    }
    segments.push({ text: codeMatch[0], kind: 'text' });
    outerCursor = codeMatch.index + codeMatch[0].length;
  }
  if (outerCursor < text.length) {
    processPlainChunk(text.slice(outerCursor));
  }

  return segments;
}

export function extractPromptContextTags(
  text: string,
  knownBotNames: string[] = [],
): ExtractedContextTags {
  const segments = splitContextAndBotMentions(text, knownBotNames);
  let hasErrors = false;
  let hasGit = false;
  let hasPort = false;
  const filePaths: string[] = [];
  const seenFiles = new Set<string>();

  for (const seg of segments) {
    if (seg.kind !== 'context_tag') continue;
    if (seg.tagType === 'errors') hasErrors = true;
    else if (seg.tagType === 'git') hasGit = true;
    else if (seg.tagType === 'port') hasPort = true;
    else if (seg.tagType === 'file' && seg.value && !seenFiles.has(seg.value)) {
      seenFiles.add(seg.value);
      filePaths.push(seg.value);
    }
  }

  return { hasErrors, hasGit, hasPort, filePaths, segments };
}

const md: MarkdownIt = new MarkdownIt({
  html: false,
  linkify: true,
  breaks: true,
  highlight(str: string, lang: string): string {
    const cleanLang = (lang || '').trim().toLowerCase();
    const safeLang = cleanLang ? md.utils.escapeHtml(cleanLang) : '';
    // Avoid O(N^2) re-highlighting during rapid 48ms streaming chunks
    if (streamingHighlightDisabled || !cleanLang || !hljs.getLanguage(cleanLang)) {
      return safeLang
        ? `<pre class="hljs"><code data-lang="${safeLang}">${md.utils.escapeHtml(str)}</code></pre>`
        : `<pre class="hljs"><code>${md.utils.escapeHtml(str)}</code></pre>`;
    }
    const cacheKey = `${cleanLang}:${str.length}:${str.slice(0, 64)}:${str.slice(-64)}`;
    const cached = highlightCache.get(cacheKey);
    if (cached && str.length <= 24000) {
      return cached;
    }
    try {
      const html = `<pre class="hljs"><code data-lang="${safeLang}">${hljs.highlight(str, { language: cleanLang }).value}</code></pre>`;
      if (str.length <= 24000) {
        if (highlightCache.size >= MAX_HIGHLIGHT_CACHE) {
          const firstKey = highlightCache.keys().next().value;
          if (firstKey !== undefined) highlightCache.delete(firstKey);
        }
        highlightCache.set(cacheKey, html);
      }
      return html;
    } catch {
      return `<pre class="hljs"><code data-lang="${safeLang}">${md.utils.escapeHtml(str)}</code></pre>`;
    }
  },
});

md.core.ruler.after('linkify', 'bot_mentions', (state) => {
  const TokenCtor = state.Token;
  const knownBotNames: string[] = Array.isArray(state.env?.knownBotNames)
    ? state.env.knownBotNames
    : [];
  const botNameSet = new Set(knownBotNames.map((n) => n.trim().toLowerCase()).filter(Boolean));
  const mentionRegex = buildCombinedTagAndMentionRegex(knownBotNames);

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
        const ctx = classifyContextTagToken(mention);
        const isCtx = Boolean(ctx) && !botNameSet.has(mention.slice(1).toLowerCase());
        const span = new TokenCtor('html_inline', '', 0);
        span.content = isCtx
          ? `<span class="mention-bot-blue mention-context-chip">${md.utils.escapeHtml(mention)}</span>`
          : `<span class="mention-bot-blue">${md.utils.escapeHtml(mention)}</span>`;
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
 * Strips raw textual tool-call markup or special model delimiters (<tool_call>,
 * <minimax:tool_call>, <function_calls>, <invoke>, [TOOL_CALL], DeepSeek delimiters,
 * or raw tool-call JSON payloads) so internal model calls never leak into chat UI.
 */
export function stripLeakedToolMarkup(raw: string, isStreaming = false): string {
  if (!raw) return '';
  let out = raw;
  // Remove complete tagged tool-call blocks
  out = out.replace(
    /<(?:tool_call|minimax:tool_call|function_calls|function_call|tool_calls)\b[^>]*>[\s\S]*?<\/(?:tool_call|minimax:tool_call|function_calls|function_call|tool_calls)>/gi,
    '',
  );
  out = out.replace(/<function=[^>]+>[\s\S]*?<\/function>/gi, '');
  out = out.replace(/<invoke\b[^>]*>[\s\S]*?<\/invoke>/gi, '');
  out = out.replace(/\[TOOL_CALLS?\][\s\S]*?\[\/TOOL_CALLS?\]/gi, '');
  out = out.replace(/<｜tool▁calls▁begin｜>[\s\S]*?<｜tool▁calls▁end｜>/g, '');
  out = out.replace(/<｜tool▁call▁begin｜>[\s\S]*?<｜tool▁call▁end｜>/g, '');
  out = out.replace(/<\|tool_calls_begin\|>[\s\S]*?<\|tool_calls_end\|>/g, '');
  out = out.replace(/<\|tool_call_begin\|>[\s\S]*?<\|tool_call_end\|>/g, '');
  out = out.replace(/<!--\s*GOAL_(?:COMPLETE|CANCELLED)\s*-->/g, '');
  out = out.replace(/(?:^|\n)\s*call:(?:default_api:)?[a-zA-Z_][a-zA-Z0-9_]*\s*\{[\s\S]*?\}\s*(?=\n|$)/g, '\n');

  // Remove unclosed trailing tool-call tags (critical while streaming OR truncated output)
  const unclosedIdx = out.search(
    /<(?:tool_call|minimax:tool_call|function_calls|function_call|tool_calls)\b|<function=|<invoke\b|\[TOOL_CALLS?\]|<｜tool▁calls?▁begin｜>|<\|tool_calls?_begin\|>/i,
  );
  if (unclosedIdx >= 0) {
    out = out.slice(0, unclosedIdx);
  }
  if (isStreaming) {
    // Also hide partial opening tag suffix right at the stream edge (e.g. "<tool_ca")
    out = out.replace(/<(?:tool_c|minimax:|function_|invoke|｜tool|!–)/i, '');
  }

  // Strip standalone fenced or bare JSON tool call objects containing both "name" and "arguments"/"parameters"
  out = out.replace(/```(?:json|tool_call)?\s*\r?\n\s*\{[\s\S]*?"(?:name|function)"\s*:[\s\S]*?"(?:arguments|parameters|params)"\s*:[\s\S]*?\}\s*\r?\n```/gi, '');
  out = out.replace(/(?:^|\n)\s*\{\s*"(?:name|function)"\s*:\s*"[a-zA-Z0-9_.:-]+"[\s\S]*?"(?:arguments|parameters|params)"\s*:[\s\S]*?\}\s*(?=\n|$)/g, '\n');
  return out.replace(/\n{3,}/g, '\n\n').trimEnd();
}

/**
 * Balances unclosed fenced code blocks or dangling bold markers during token streaming
 * so streaming renders smoothly and matches the final single-pass render without visual jumps.
 */
export function stabilizeStreamingMarkdown(raw: string, isStreaming: boolean): string {
  const cleaned = stripLeakedToolMarkup(raw, isStreaming);
  if (!isStreaming) return cleaned;
  let out = cleaned;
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
  const namesKey = knownBotNames.length > 0 ? knownBotNames.join('\0') : '';
  const now = Date.now();
  // Lightweight streaming fast-path: throttle heavy markdown-it parses during rapid token chunks
  if (
    isStreaming &&
    raw.length > 1800 &&
    lastStreamRenderHtml &&
    lastStreamRenderKey === namesKey &&
    now - lastStreamRenderAtMs < STREAM_RENDER_THROTTLE_MS &&
    raw.length - lastStreamRenderHtml.length < 400
  ) {
    return lastStreamRenderHtml;
  }

  const stabilized = stabilizeStreamingMarkdown(raw, isStreaming);
  const prevFlag = streamingHighlightDisabled;
  streamingHighlightDisabled = isStreaming;
  let rendered = '';
  try {
    rendered = md.render(stabilized, { knownBotNames });
  } finally {
    streamingHighlightDisabled = prevFlag;
  }

  const sanitized =
    typeof window !== 'undefined' && typeof DOMPurify?.sanitize === 'function'
      ? DOMPurify.sanitize(rendered, {
          ALLOWED_TAGS: [
            'p', 'br', 'strong', 'em', 'del', 'code', 'pre', 'blockquote',
            'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
            'ul', 'ol', 'li', 'input',
            'table', 'thead', 'tbody', 'tr', 'th', 'td',
            'a', 'hr', 'span',
          ],
          ALLOWED_ATTR: ['href', 'target', 'rel', 'class', 'type', 'checked', 'disabled', 'data-lang'],
          FORBID_TAGS: ['script', 'style', 'iframe', 'object', 'embed', 'form', 'button', 'textarea', 'select'],
        })
      : rendered
          .replace(/<script[\s\S]*?>[\s\S]*?<\/script>/gi, '')
          .replace(/<\/?(button|form|iframe|object|embed|style|textarea|select)[^>]*>/gi, '');

  if (isStreaming) {
    lastStreamRenderAtMs = now;
    lastStreamRenderKey = namesKey;
    lastStreamRenderHtml = sanitized;
  } else if (lastStreamRenderKey === namesKey) {
    lastStreamRenderHtml = '';
  }
  return sanitized;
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
