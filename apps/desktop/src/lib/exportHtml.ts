import DOMPurify from 'dompurify';
import { renderSafeMarkdown } from './markdown';
import type { SearchCitation } from './runtime';

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function safeCitationUrl(url?: string): string {
  const trimmed = (url || '').trim();
  if (/^https?:\/\//i.test(trimmed)) {
    return trimmed;
  }
  return '#blocked-unsafe-url';
}

function sanitizeFragment(html: string): string {
  if (typeof window !== 'undefined' && typeof DOMPurify?.sanitize === 'function') {
    return DOMPurify.sanitize(html, {
      ALLOWED_TAGS: [
        'p', 'br', 'strong', 'em', 'del', 'code', 'pre', 'blockquote',
        'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
        'ul', 'ol', 'li', 'input',
        'table', 'thead', 'tbody', 'tr', 'th', 'td',
        'a', 'hr', 'span', 'section', 'article', 'header', 'footer', 'div',
      ],
      ALLOWED_ATTR: ['href', 'target', 'rel', 'class', 'type', 'checked', 'disabled', 'data-lang'],
      FORBID_TAGS: ['script', 'style', 'iframe', 'object', 'embed', 'form', 'button', 'textarea', 'select'],
      FORBID_ATTR: ['onerror', 'onload', 'onclick', 'onmouseover', 'onfocus'],
    });
  }
  return html
    .replace(/<(?:script|iframe|object|embed|svg|style)[\s\S]*?>[\s\S]*?<\/(?:script|iframe|object|embed|svg|style)>/gi, '')
    .replace(/<(?:script|iframe|object|embed|svg|style)[^>]*\/?>/gi, '')
    .replace(/\son[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    .replace(/(?:javascript|vbscript|data:text\/html):/gi, '#blocked:');
}

export function buildSafeResearchExportHtml(
  title: string,
  markdownContent: string,
  citations: SearchCitation[] = [],
  knownBotNames: string[] = [],
): string {
  const safeTitle = escapeHtml((title || 'Gemini Bots Research Report').trim().slice(0, 140));
  const rawMarkdownHtml = renderSafeMarkdown(markdownContent || '', false, knownBotNames);

  // Split rendered markdown into slides on h1/h2 boundaries when present
  const sections = rawMarkdownHtml
    .split(/(?=<h[12][^>]*>)/i)
    .map((chunk) => chunk.trim())
    .filter(Boolean);

  const slidesMarkup = (sections.length > 0 ? sections : [rawMarkdownHtml])
    .map(
      (sectionHtml, idx) =>
        `<section class="slide-card"><div class="slide-num">Slide ${idx + 1}</div><div class="slide-body">${sanitizeFragment(sectionHtml)}</div></section>`,
    )
    .join('\n');

  const citationsMarkup =
    citations.length > 0
      ? `<section class="slide-card citations-slide">
          <div class="slide-num">Sources (${citations.length})</div>
          <h2>Verified Citations</h2>
          <ul class="citations-list">
            ${citations
              .map((cit) => {
                const href = escapeHtml(safeCitationUrl(cit.canonical_url));
                const label = escapeHtml(cit.title || cit.canonical_url || 'Source');
                const domain = escapeHtml(cit.domain || '');
                const excerpt = escapeHtml(cit.excerpt || cit.verified_excerpt || cit.snippet || '');
                return `<li>
                  <a href="${href}" target="_blank" rel="noopener noreferrer">${label}</a>
                  ${domain ? `<span class="domain-pill">${domain}</span>` : ''}
                  ${excerpt ? `<p class="cit-excerpt">${excerpt}</p>` : ''}
                </li>`;
              })
              .join('\n')}
          </ul>
        </section>`
      : '';

  const safeBody = sanitizeFragment(`${slidesMarkup}\n${citationsMarkup}`);

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:;" />
  <title>${safeTitle}</title>
  <style>
    :root { color-scheme: dark; }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 32px 20px 64px;
      background: #0d0e12;
      color: #f2f2f4;
      font-family: Inter, -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
      line-height: 1.6;
    }
    .deck-wrap { max-width: 920px; margin: 0 auto; display: grid; gap: 22px; }
    .deck-header {
      padding: 20px 24px;
      border-radius: 16px;
      background: #16181f;
      border: 1px solid rgba(255,255,255,0.12);
    }
    .deck-header h1 { margin: 0 0 6px; font-size: 24px; }
    .deck-meta { font-size: 12.5px; color: #9ca3af; }
    .slide-card {
      padding: 24px;
      border-radius: 16px;
      background: #14161c;
      border: 1px solid rgba(255,255,255,0.1);
      break-inside: avoid;
      page-break-inside: avoid;
    }
    .slide-num {
      display: inline-block;
      font-size: 11px;
      font-weight: 600;
      text-transform: uppercase;
      letter-spacing: 0.06em;
      color: #60a5fa;
      margin-bottom: 10px;
    }
    .slide-body h1, .slide-body h2, .slide-body h3 { margin-top: 0; color: #fff; }
    .slide-body pre {
      background: #0b0c10;
      border: 1px solid rgba(255,255,255,0.08);
      border-radius: 10px;
      padding: 12px;
      overflow-x: auto;
      font-family: 'JetBrains Mono', Consolas, monospace;
      font-size: 12.5px;
    }
    .slide-body table { width: 100%; border-collapse: collapse; margin: 12px 0; }
    .slide-body th, .slide-body td {
      border: 1px solid rgba(255,255,255,0.1);
      padding: 8px 10px;
      text-align: left;
    }
    .slide-body th { background: #1c1f28; }
    a { color: #60a5fa; }
    .citations-list { list-style: none; padding: 0; margin: 0; display: grid; gap: 12px; }
    .citations-list li {
      padding: 10px 12px;
      border-radius: 10px;
      background: #1b1d25;
      border: 1px solid rgba(255,255,255,0.08);
    }
    .domain-pill {
      margin-left: 8px;
      padding: 2px 8px;
      border-radius: 999px;
      background: rgba(96,165,250,0.14);
      color: #60a5fa;
      font-size: 11px;
    }
    .cit-excerpt { margin: 6px 0 0; font-size: 12.5px; color: #9ca3af; }
    @media print {
      body { background: #0d0e12; padding: 0; }
      .slide-card { page-break-after: always; }
    }
  </style>
</head>
<body>
  <main class="deck-wrap">
    <header class="deck-header">
      <h1>${safeTitle}</h1>
      <div class="deck-meta">Exported from Gemini Bots Studio</div>
    </header>
    ${safeBody}
  </main>
</body>
</html>`;
}
