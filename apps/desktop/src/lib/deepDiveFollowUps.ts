import type { RuntimeApiClient } from './runtime';
import type { DiveState } from './deepDive';

// At most one background transcription in flight, plus two waiting. The
// runtime returns text *only* for a complete, directly addressed utterance.
export class DeepDiveFollowUps {
  private commands: { text: string; expires: number }[] = [];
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

  listen(client: RuntimeApiClient, payload: Record<string, unknown>, onReady: () => void,
         onFailure: (reason: string) => void) {
    this.commands = this.commands.filter(item => item.expires > Date.now());
    if (this.pending >= 3 || this.commands.length >= 3) return;
    const { signal } = this.controller;
    const expires = Date.now() + 60_000;
    this.pending++;
    this.tail = this.tail.then(async () => {
      if (signal.aborted || Date.now() >= expires) return;
      const r: DiveState = await client.deepDive('audio', { ...payload, listen_only: true }, signal);
      if (signal.aborted) return;
      if (r.reason && ['login_401', 'limit_429', 'deepdive_limit', 'budget', 'stt_unavailable'].includes(r.reason)) {
        onFailure(r.reason);
        return;
      }
      const text = r.text?.trim();
      this.commands = this.commands.filter(item => item.expires > Date.now());
      if (!text || this.commands.length >= 3 || Date.now() >= expires) return;
      this.commands.push({ text, expires });
      onReady();
    }).catch(() => {
      if (!signal.aborted) onFailure('unverified');
    }).finally(() => {
      if (!signal.aborted) this.pending--;
    });
    return this.tail;
  }

  take(phase: string) {
    if (!['ready', 'done', 'verified', 'check'].includes(phase)) return;
    while (this.commands.length) {
      const item = this.commands.shift()!;
      if (Date.now() < item.expires) return item.text;
    }
  }
}
