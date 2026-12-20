// Adapted from Opensky (https://github.com/saadkamal/opensky) @ 4a9ef71015c045ef5daf0ff4c9d138876aac53f6
// Copyright (c) 2026 Saad Kamal and Opensky contributors — MIT License

export const READ_TIMEOUT_MS = 700;
export const IDLE_TIMEOUT_MS = 120_000;
export const MAX_PIXELS = 4_000_000;
export const MIN_WORD_CONFIDENCE = 0.78;

export type OcrWordRect = {
  left: number;
  right: number;
  top: number;
  bottom: number;
};

export type OcrWord = {
  text: string;
  confidence: number;
  flags: number;
  rect: OcrWordRect;
};

export type LabelMatchResult = {
  x: number;
  y: number;
};

export type DecodedFrame = {
  width: number;
  height: number;
  data: Uint8Array | ArrayLike<number>;
};

export type LabelWorkerJob = {
  id: number;
  width: number;
  height: number;
  data: DecodedFrame['data'];
};

export type LabelWorkerMessage = {
  id?: number;
  words: OcrWord[];
};

export type LabelWorkerLike = {
  postMessage(job: LabelWorkerJob): void;
  terminate(): unknown;
  on(
    event: 'message' | 'error' | 'exit',
    listener: (...args: unknown[]) => void,
  ): unknown;
  ref?: () => void;
  unref?: () => void;
};

export type LabelReadResult = {
  words: OcrWord[];
  width: number;
  height: number;
};

export type LabelPoolOptions<TFrame = unknown> = {
  timeout?: number;
  idleMs?: number;
  decode: (frame: TFrame) => DecodedFrame | null;
  createWorker: () => LabelWorkerLike;
};

type TimerHandle = ReturnType<typeof setTimeout>;

type PendingRequest = {
  id: number;
  resolve: (value: LabelReadResult | null) => void;
  width: number;
  height: number;
  data: DecodedFrame['data'];
  signal?: AbortSignal;
  abort: () => void;
  timer: TimerHandle;
};

function unrefTimer(timer: TimerHandle | null): void {
  if (timer && typeof (timer as { unref?: () => void }).unref === 'function') {
    (timer as { unref: () => void }).unref();
  }
}

/**
 * Strictly read-only label verifier. Accepts only a unique, complete label
 * whose every word passes the >= 0.78 confidence threshold and whose center
 * lies inside the normalized 0..1000 image bounds. Never creates input actions.
 */
export function matchLabel(
  words: readonly OcrWord[],
  target: string,
  width: number,
  height: number,
): LabelMatchResult | null {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    return null;
  }
  const clean = (text: string): string =>
    text
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, ' ')
      .trim();

  const full = clean(target).replace(/^(?:the )/, '');
  // "the copy link" may name a "Copy link" control or a "Copy" link.
  const names = [full, full.replace(/ (?:button|tab|link)$/, '')];
  if (names[1].length < 2 || /[^\x00-\x7f]/.test(target)) return null;

  const matches: LabelMatchResult[] = [];
  let line: OcrWord[] = [];

  for (const word of words) {
    const text = clean(word.text);
    if (text) line.push({ ...word, text });
    if (!(word.flags & 2)) continue;
    if (
      line.length > 1 &&
      line[0].confidence < 0.65 &&
      /^(?:ii|ll|il|li|1)$/.test(line[0].text)
    ) {
      line.shift();
    }
    if (
      names.includes(line.map((w) => w.text).join(' ')) &&
      line.every((w) => w.confidence >= MIN_WORD_CONFIDENCE)
    ) {
      const rects = line.map((w) => w.rect);
      const lastRect = rects[rects.length - 1];
      const x = Math.round((500 * (rects[0].left + lastRect.right)) / width);
      const y = Math.round(
        (500 *
          (Math.min(...rects.map((r) => r.top)) +
            Math.max(...rects.map((r) => r.bottom)))) /
          height,
      );
      if (x >= 0 && x <= 1000 && y >= 0 && y <= 1000) matches.push({ x, y });
    }
    line = [];
  }

  return matches.length === 1 ? matches[0] : null;
}

/**
 * Serialized single-worker queue with monotonic request ids. Only one frame is
 * in flight at a time; cancelled or timed-out queued jobs are dropped before
 * reaching the worker, and losing the active job terminates the worker so a
 * subsequent read starts cleanly without stale responses polluting it.
 */
export class LabelPool<TFrame = unknown> {
  readonly timeout: number;
  readonly idleMs: number;
  private readonly decode: (frame: TFrame) => DecodedFrame | null;
  private readonly createWorker: () => LabelWorkerLike;

  worker: LabelWorkerLike | null = null;
  private active: PendingRequest | null = null;
  private queue: PendingRequest[] = [];
  private pending = new Map<number, PendingRequest>();
  private nextId = 0;
  private idleTimer: TimerHandle | null = null;

  constructor(options: LabelPoolOptions<TFrame>) {
    this.timeout = options.timeout ?? READ_TIMEOUT_MS;
    this.idleMs = options.idleMs ?? IDLE_TIMEOUT_MS;
    this.decode = options.decode;
    this.createWorker = options.createWorker;
  }

  private ensureWorker(): LabelWorkerLike {
    if (this.idleTimer !== null) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    if (this.worker) return this.worker;
    const worker = this.createWorker();
    this.worker = worker;
    worker.on('message', (message) =>
      this.receive(worker, message as LabelWorkerMessage | undefined),
    );
    worker.on('error', () => this.fail(worker));
    worker.on('exit', () => this.fail(worker));
    worker.unref?.();
    return worker;
  }

  private receive(
    worker: LabelWorkerLike,
    message: LabelWorkerMessage | undefined,
  ): void {
    if (worker !== this.worker) return;
    if (message?.id === undefined) return;
    const request = this.pending.get(message.id);
    if (!request || request !== this.active) return;
    this.finish(request.id, {
      words: message.words,
      width: request.width,
      height: request.height,
    });
  }

  private finish(id: number, value: LabelReadResult | null): void {
    const request = this.pending.get(id);
    if (!request) return;
    this.pending.delete(id);
    clearTimeout(request.timer);
    request.signal?.removeEventListener('abort', request.abort);
    if (this.active === request) this.active = null;
    request.resolve(value);
    this.afterSettle();
  }

  /**
   * Cancel a specific request id, or the currently active request when `id` is
   * omitted. Queued requests are removed without ever reaching the worker; an
   * active request terminates its worker so stale replies are dropped.
   */
  cancel(id?: number): void {
    const targetId = id ?? this.active?.id;
    if (targetId === undefined) return;
    const request = this.pending.get(targetId);
    if (!request) return;
    if (request === this.active) {
      this.dropWorker(true);
    } else {
      const index = this.queue.indexOf(request);
      if (index !== -1) this.queue.splice(index, 1);
    }
    this.finish(targetId, null);
  }

  /**
   * Abort the active job and every queued job, terminating the worker so no
   * stale response can ever settle later work.
   */
  abort(): void {
    this.queue = [];
    this.dropWorker(true);
    for (const id of [...this.pending.keys()]) {
      this.finish(id, null);
    }
  }

  private dropWorker(terminate: boolean): void {
    if (this.idleTimer !== null) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    const worker = this.worker;
    this.worker = null;
    this.active = null;
    if (worker && terminate) worker.terminate();
  }

  private pump(): void {
    while (!this.active && this.queue.length > 0) {
      const request = this.queue.shift()!;
      if (this.pending.get(request.id) !== request) continue;
      let worker: LabelWorkerLike;
      try {
        worker = this.ensureWorker();
      } catch {
        this.finish(request.id, null);
        continue;
      }
      this.active = request;
      worker.ref?.();
      try {
        worker.postMessage({
          id: request.id,
          width: request.width,
          height: request.height,
          data: request.data,
        });
      } catch {
        this.dropWorker(true);
        this.finish(request.id, null);
      }
    }
  }

  private afterSettle(): void {
    this.pump();
    if (this.pending.size > 0) return;
    this.worker?.unref?.();
    if (!this.worker) return;
    if (this.idleTimer !== null) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      if (!this.worker || this.pending.size > 0) return;
      const worker = this.worker;
      this.worker = null;
      this.active = null;
      this.idleTimer = null;
      worker.terminate();
    }, this.idleMs);
    unrefTimer(this.idleTimer);
  }

  private fail(worker: LabelWorkerLike): void {
    if (worker !== this.worker) return;
    this.dropWorker(true);
    this.queue = [];
    for (const id of [...this.pending.keys()]) {
      this.finish(id, null);
    }
  }

  read(frame: TFrame | null | undefined, signal?: AbortSignal): Promise<LabelReadResult | null> {
    if (!frame || signal?.aborted) return Promise.resolve(null);
    let image: DecodedFrame | null;
    try {
      image = this.decode(frame);
    } catch {
      return Promise.resolve(null);
    }
    if (!image) return Promise.resolve(null);
    const { width, height, data } = image;
    if (!width || !height || width * height > MAX_PIXELS) {
      return Promise.resolve(null);
    }
    return new Promise((resolve) => {
      const id = ++this.nextId;
      const request: PendingRequest = {
        id,
        resolve,
        width,
        height,
        data,
        signal,
        abort: () => this.cancel(id),
        timer: setTimeout(() => this.cancel(id), this.timeout),
      };
      this.pending.set(id, request);
      this.queue.push(request);
      signal?.addEventListener('abort', request.abort, { once: true });
      this.pump();
    });
  }

  close(): void {
    this.abort();
  }
}

/**
 * Pure read-only helper: read OCR words via caller-supplied reader and verify
 * a single unambiguous target label match.
 */
export async function readLabel<TFrame>(
  frame: TFrame | null | undefined,
  target: string,
  read: (
    input: TFrame,
    signal?: AbortSignal,
  ) => Promise<LabelReadResult | null>,
  signal?: AbortSignal,
): Promise<LabelMatchResult | null> {
  if (!frame || signal?.aborted) return null;
  const result = await read(frame, signal);
  if (!result) return null;
  return matchLabel(result.words, target, result.width, result.height);
}
