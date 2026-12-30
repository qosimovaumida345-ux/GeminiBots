import type { RuntimeApiClient } from './runtime';
import type { DiveState } from './deepDive';

export const FOLLOW_UP_TTL_MS = 10_000;

export interface FollowUpContext {
  hwnd: number;
  title: string;
}

function normalizeFollowUpTitle(title: string): string {
  let out = (title || '').trim();
  // Ignore dynamic unread badge counters like "(2) Telegram" or "Telegram (14)".
  for (let i = 0; i < 4; i += 1) {
    const next = out
      .replace(/^\s*[[(]\s*\d+\+?\s*[\])]\s*/, '')
      .replace(/\s*[[(]\s*\d+\+?\s*[\])]\s*$/, '')
      .trim();
    if (next === out) break;
    out = next;
  }
  return out.replace(/\s+/g, ' ').toLowerCase();
}

export function followUpContextMatches(
  captured?: FollowUpContext,
  current?: FollowUpContext,
): boolean {
  if (!captured || (captured.hwnd <= 0 && !captured.title.trim())) return true;
  if (!current || (current.hwnd <= 0 && !current.title.trim())) return false;
  if (captured.hwnd > 0 && current.hwnd <= 0) return false;
  if (captured.hwnd > 0 && current.hwnd > 0 && captured.hwnd !== current.hwnd) {
    return false;
  }
  const a = normalizeFollowUpTitle(captured.title);
  const b = normalizeFollowUpTitle(current.title);
  if (a && a !== b) {
    return false;
  }
  return true;
}

// At most one background transcription in flight, plus two waiting. The
// runtime returns text *only* for a complete, directly addressed utterance.
export class DeepDiveFollowUps {
  private commands: { text: string; expires: number; context?: FollowUpContext }[] = [];
  private controller = new AbortController();
  private tail = Promise.resolve();
  private pending = 0;

  clear() {
    this.controller.abort();
    this.controller = new AbortController();
    this.tail = Promise.resolve();
    this.pending = 0;
    this.commands = [];
  }

  hasPending(): boolean {
    this.commands = this.commands.filter(item => item.expires > Date.now());
    return this.commands.length > 0;
  }

  listen(
    client: RuntimeApiClient,
    payload: Record<string, unknown>,
    onReady: () => void,
    onFailure: (reason: string) => void,
    context?: FollowUpContext,
  ) {
    this.commands = this.commands.filter(item => item.expires > Date.now());
    if (this.pending + this.commands.length >= 3) return;
    const { signal } = this.controller;
    // Bound lifetime from capture, including any queue and recognition delay.
    const expires = Date.now() + FOLLOW_UP_TTL_MS;
    const capturedContext = context ? { hwnd: context.hwnd, title: context.title } : undefined;
    this.pending++;
    this.tail = this.tail.then(async () => {
      if (signal.aborted || Date.now() >= expires) return;
      const r: DiveState = await client.deepDive('audio', { ...payload, listen_only: true }, signal);
      if (signal.aborted || Date.now() >= expires) return;
      if (r.reason && ['login_401', 'limit_429', 'deepdive_limit', 'budget', 'stt_unavailable'].includes(r.reason)) {
        onFailure(r.reason);
        return;
      }
      const text = r.text?.trim();
      this.commands = this.commands.filter(item => item.expires > Date.now());
      if (!text || this.commands.length >= 3) return;
      this.commands.push({ text, expires, context: capturedContext });
      onReady();
    }).catch(() => {
      if (!signal.aborted) onFailure('unverified');
    }).finally(() => {
      if (!signal.aborted) this.pending--;
    });
    return this.tail;
  }

  take(phase: string, currentContext?: FollowUpContext): string | undefined {
    if (!['ready', 'done', 'verified', 'check'].includes(phase)) return undefined;
    while (this.commands.length) {
      const item = this.commands.shift()!;
      if (Date.now() >= item.expires) continue;
      if (!followUpContextMatches(item.context, currentContext)) {
        continue;
      }
      return item.text;
    }
    return undefined;
  }

  takeWithStatus(
    phase: string,
    currentContext?: FollowUpContext,
  ): { text?: string; droppedForContext?: boolean } {
    if (!['ready', 'done', 'verified', 'check'].includes(phase)) return {};
    let droppedForContext = false;
    while (this.commands.length) {
      const item = this.commands.shift()!;
      if (Date.now() >= item.expires) continue;
      if (!followUpContextMatches(item.context, currentContext)) {
        droppedForContext = true;
        continue;
      }
      return { text: item.text, droppedForContext };
    }
    return droppedForContext ? { droppedForContext: true } : {};
  }
}
