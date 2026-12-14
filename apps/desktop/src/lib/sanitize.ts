export function looksLikeRawHtmlError(raw: string): boolean {
  const sample = String(raw || '').slice(0, 4096).toLowerCase();
  return (
    sample.includes('<!doctype html') ||
    sample.includes('<html') ||
    sample.includes('</html>') ||
    (sample.includes('<head') && sample.includes('<title')) ||
    (sample.includes('<style') &&
      (sample.includes('blocked') ||
        sample.includes('forbidden') ||
        sample.includes('cloudflare') ||
        sample.includes('access denied')))
  );
}

export function sanitizeDisplayError(raw: unknown): string {
  const input = String(raw ?? '').trim();
  if (!input) return '';
  if (!looksLikeRawHtmlError(input)) {
    return input;
  }

  const bounded = input.slice(0, 24_000);
  const cleanTag = (s?: string) =>
    String(s || '')
      .replace(/<[^>]+>/g, ' ')
      .replace(/&amp;/g, '&')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .replace(/&nbsp;/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();

  const title = cleanTag(/<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(bounded)?.[1]);
  const h1 = cleanTag(/<h1\b[^>]*>([\s\S]*?)<\/h1>/i.exec(bounded)?.[1]);
  const headline =
    title && h1 && title.toLowerCase() !== h1.toLowerCase()
      ? `${title}: ${h1}`
      : title || h1 || '';

  const stripped = cleanTag(
    bounded
      .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' '),
  );
  const lower = stripped.toLowerCase();
  const idMatch = /\b(?:request|ray|incident)\s*(?:id|#)?[:#\s]+([a-z0-9_-]{6,48})\b/i.exec(stripped);

  let reason = headline || stripped.slice(0, 160) || 'Target returned an HTML error page';
  if (lower.includes('web application firewall') || /\bwaf\b/.test(lower)) {
    reason = headline
      ? `${headline} — Blocked by website firewall (WAF)`
      : 'Blocked by website firewall (WAF)';
  } else if (lower.includes('cloudflare') && (lower.includes('blocked') || lower.includes('attention required'))) {
    reason = headline
      ? `${headline} — Blocked by Cloudflare protection`
      : 'Blocked by Cloudflare protection';
  } else if (lower.includes('verify you are human') || lower.includes('turnstile')) {
    reason = headline
      ? `${headline} — Blocked by anti-bot verification challenge`
      : 'Blocked by anti-bot verification challenge';
  } else if (lower.includes('access denied') || lower.includes('you have been blocked')) {
    reason = headline
      ? `${headline} — Access blocked by upstream server`
      : 'Access blocked by upstream server';
  }

  const out = idMatch?.[1] && !reason.includes(idMatch[1]) ? `${reason} (ID: ${idMatch[1]})` : reason;
  return out.length > 260 ? `${out.slice(0, 257)}...` : out;
}
